import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';

const exe = fileURLToPath(new URL('./bin/WhatsAppAutoCount.exe', import.meta.url));
const reject = code => Object.assign(new Error(code), { code });

function runBridge(request, env) {
  return new Promise((resolve, rejectPromise) => {
    const child = childProcess.spawn(exe, [], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    const fail = code => rejectPromise(reject(code));
    const unknown = request.operation === 'createInvoice' ? 'SAVE_OUTCOME_UNKNOWN' : 'BRIDGE_FAILED';
    child.on('error', error => fail(error.code === 'ENOENT' ? 'BRIDGE_NOT_BUILT' : 'BRIDGE_START_FAILED'));
    child.stdin.on('error', () => fail(unknown));
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('close', exitCode => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8').trim()); }
      catch { return fail(unknown); }
      if (exitCode === 0 && body?.ok === true) return resolve(body.result);
      fail(typeof body?.error === 'string' && /^[A-Z_]+$/.test(body.error) ? body.error : unknown);
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function productKey({ itemCode, unit, location }) {
  return { itemCode, unit, location };
}

// The two switches are independent. A Windows-authenticated reader can never enable posting.
export function createAutoCount(options = {}) {
  const { testReads = process.env.WA_AC_TEST_READS === '1', sdk = false, allowInvoice = false } = options;
  const session = Object.hasOwn(options, 'sdkCredentials');
  let credentials = null;
  let closed = false;
  if (session) {
    const supplied = options.sdkCredentials;
    if (!supplied || !Object.hasOwn(supplied, 'user') || !Object.hasOwn(supplied, 'password') ||
        typeof supplied.user !== 'string' || !supplied.user.trim() || supplied.user.includes('\0') ||
        typeof supplied.password !== 'string' || supplied.password.includes('\0')) {
      throw reject('MISSING_CONFIGURATION');
    }
    credentials = { user: supplied.user.trim(), password: supplied.password };
  }
  const base = {};
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramData']) {
    if (process.env[name]) base[name] = process.env[name];
  }
  async function read(request) {
    if (closed) throw reject('SESSION_CLOSED');
    if (testReads !== true) throw reject('TEST_READS_DISABLED');
    return runBridge(request, { ...base, WA_AC_TEST_READS: '1' });
  }
  async function runSdk(request) {
    if (closed) throw reject('SESSION_CLOSED');
    if (sdk !== true || (!session && process.env.WA_AC_ENABLED !== '1')) throw reject('AUTOCOUNT_DISABLED');
    const env = { ...base, WA_AC_ENABLED: '1' };
    if (request.operation === 'createInvoice') {
      if (allowInvoice !== true || (!session && process.env.WA_AC_ALLOW_INVOICE !== '1'))
        throw reject('INVOICE_DISABLED');
      env.WA_AC_ALLOW_INVOICE = '1';
    }
    // A private SDK login is sent only in the single-request stdin pipe, never
    // on the command line, through process.env, or to the Windows reader.
    if (session) return runBridge({ ...request, sdkCredentials: credentials }, { ...env, WA_AC_SESSION: '1' });
    for (const name of ['WA_AC_BOOK_ID', 'WA_AC_USER', 'WA_AC_PASSWORD']) {
      if (!process.env[name]) throw reject('MISSING_CONFIGURATION');
      env[name] = process.env[name];
    }
    return runBridge(request, env);
  }
  return {
    close() {
      closed = true;
      credentials = null;
    },
    listCategories() {
      return read({ operation: 'listCategories' });
    },
    readCatalogue({ category, offset = 0 }) {
      if (!Number.isSafeInteger(offset) || offset < 0) return Promise.reject(reject('INVALID_CATALOGUE_PAGE'));
      return read({ operation: 'readCatalogue', category, offset });
    },
    getProducts({ keys }) {
      return read({ operation: 'getProducts', keys: keys.map(productKey) });
    },
    lookupStock(key) {
      return read({ operation: 'lookupStock', ...productKey(key) });
    },
    matchDebtor(phone) {
      return read({ operation: 'matchDebtor', phone });
    },
    async prepareOrder({ phone, lines }) {
      if (!Array.isArray(lines) || !lines.length) throw reject('INCOMPLETE_ORDER');
      return runSdk({
        operation: 'prepareOrder', phone,
        lines: lines.map(line => ({ ...productKey(line), quantity: line.quantity }))
      });
    },
    async createInvoice({ phone, debtorCode, currency, documentDate, lines, confirmed }) {
      if (confirmed !== true) throw reject('CONFIRMATION_REQUIRED');
      if (!Array.isArray(lines) || !lines.length) throw reject('INCOMPLETE_ORDER');
      return runSdk({
        operation: 'createInvoice', phone, debtorCode, currency, documentDate, confirmed,
        lines: lines.map(line => ({
          ...productKey(line), quantity: line.quantity, unitPrice: line.unitPrice,
          discount: line.discount, taxCode: line.taxCode
        }))
      });
    },
    async exportPdf({ docKey, docNo, debtorCode }) {
      if (typeof docKey !== 'string' || !/^[1-9]\d{0,18}$/.test(docKey) ||
          BigInt(docKey) > 9223372036854775807n || !docNo || !debtorCode) {
        throw reject('INVOICE_REFERENCE_REQUIRED');
      }
      const response = await runSdk({ operation: 'exportPdf', docKey, docNo, debtorCode });
      const pdf = Buffer.from(response.pdf, 'base64');
      if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw reject('PDF_INVALID');
      return pdf;
    }
  };
}
