import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createAutoCount } from './index.mjs';

test('AutoCount reads require the explicit test reader', async () => {
  const ac = createAutoCount({ testReads: false });
  await assert.rejects(ac.listCategories(), { code: 'TEST_READS_DISABLED' });
  await assert.rejects(ac.readCatalogue({ category: 'DEMO' }), { code: 'TEST_READS_DISABLED' });
  await assert.rejects(ac.getProducts({ keys: [] }), { code: 'TEST_READS_DISABLED' });
  await assert.rejects(ac.matchDebtor('0120000000'), { code: 'TEST_READS_DISABLED' });
  await assert.rejects(ac.readCatalogue({ category: 'DEMO', offset: -1 }), { code: 'INVALID_CATALOGUE_PAGE' });
});

test('A reader cannot save invoices or export documents', async () => {
  const ac = createAutoCount({ testReads: true });
  await assert.rejects(ac.prepareOrder({ lines: [] }), { code: 'INCOMPLETE_ORDER' });
  await assert.rejects(ac.prepareOrder({ lines: [{}] }), { code: 'AUTOCOUNT_DISABLED' });
  await assert.rejects(ac.createInvoice({ confirmed: 'true' }), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(ac.createInvoice({ confirmed: true, lines: [] }), { code: 'INCOMPLETE_ORDER' });
  await assert.rejects(ac.createInvoice({ confirmed: true, lines: [{}] }), { code: 'AUTOCOUNT_DISABLED' });
  await assert.rejects(ac.exportPdf({ docKey: '123', docNo: 'DEMO', debtorCode: 'TEST' }),
    { code: 'AUTOCOUNT_DISABLED' });
});

test('Invoice PDF requests require a precise Int64 string and owner reference', async () => {
  const ac = createAutoCount({ testReads: false });
  for (const docKey of [123, '0', '', '4.5', '9223372036854775808', undefined]) {
    await assert.rejects(ac.exportPdf({ docKey, docNo: 'DEMO', debtorCode: 'TEST' }),
      { code: 'INVOICE_REFERENCE_REQUIRED' });
  }
  await assert.rejects(ac.exportPdf({ docKey: '123', docNo: 'DEMO' }), { code: 'INVOICE_REFERENCE_REQUIRED' });
});

// Intercept every child invocation in these tests. No SDK, database or network is used.
function fakeBridge(t, categories = []) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (_exe, argv, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        const request = JSON.parse(chunk.toString());
        calls.push({ argv, env: opts.env, request });
        const result = request.operation === 'listCategories' ? { categories }
          : request.operation === 'exportPdf' ? { pdf: Buffer.from('%PDF-offline').toString('base64') } : {};
        child.stdout.end(JSON.stringify({ ok: true, result }));
        done();
        queueMicrotask(() => child.emit('close', 0));
      }
    });
    return child;
  });
  return calls;
}

test('listCategories returns all groups and numeric counts in one read-only request', async t => {
  const groups = Array.from({length: 62}, (_, i) => ({
    ItemGroup: 'TEST-' + String(i).padStart(2, '0'), itemCount: i + 1
  }));
  const calls = fakeBridge(t, groups);
  const book = createAutoCount({ testReads: true, sdk: true, allowInvoice: true,
    sdkCredentials: { user: 'fixture', password: 'offline' } });
  assert.deepEqual(await book.listCategories(), { categories: groups });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].request, { operation: 'listCategories' });
  assert.deepEqual(Object.keys(calls[0].env).filter(key => key.startsWith('WA_AC_')), ['WA_AC_TEST_READS']);
  book.close();
  await assert.rejects(book.listCategories(), { code: 'SESSION_CLOSED' });
  assert.equal(calls.length, 1);
});

test('Session login requires its own explicit credentials including an empty password', async t => {
  const calls = fakeBridge(t);
  for (const sdkCredentials of [undefined, null, {}, { user: 'mock' }, { user: 'mock', password: null },
    { user: ' ', password: '' }, { user: 'mock', password: '\0' }, Object.create({ user: 'mock', password: '' })]) {
    assert.throws(() => createAutoCount({ sdk: true, sdkCredentials }), { code: 'MISSING_CONFIGURATION' });
  }
  const ac = createAutoCount({ sdk: true, sdkCredentials: { user: 'mock', password: '' } });
  await ac.prepareOrder({ lines: [{}] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.sdkCredentials.password, '');
});

test('Session login preserves explicit SDK, write and customer-confirmation gates', async t => {
  const calls = fakeBridge(t);
  const sdkCredentials = { user: 'offline-operator', password: 'offline-only' };
  const example = { confirmed: true, lines: [{}] };
  for (const sdk of [undefined, false, 1, 'true']) {
    const ac = createAutoCount({ sdkCredentials, sdk, allowInvoice: true });
    await assert.rejects(ac.createInvoice(example), { code: 'AUTOCOUNT_DISABLED' });
  }
  for (const allowInvoice of [undefined, false, 1, 'true']) {
    const ac = createAutoCount({ sdkCredentials, sdk: true, allowInvoice });
    await assert.rejects(ac.createInvoice(example), { code: 'INVOICE_DISABLED' });
  }
  const ac = createAutoCount({ sdkCredentials, sdk: true, allowInvoice: true });
  await assert.rejects(ac.createInvoice({ ...example, confirmed: 'yes' }), { code: 'CONFIRMATION_REQUIRED' });
  assert.equal(calls.length, 0);
});

test('Session credentials remain private to each SDK pipe and are released when closed', async t => {
  const calls = fakeBridge(t);
  const first = { user: 'offline-first', password: 'secret-first & 測試' };
  const second = { user: 'offline-second', password: 'secret-second' };
  const a = createAutoCount({ sdk: true, allowInvoice: true, testReads: true, sdkCredentials: first });
  const b = createAutoCount({ sdk: true, sdkCredentials: second });
  first.password = 'changed';
  await a.prepareOrder({ lines: [{}] });
  await b.prepareOrder({ lines: [{}] });
  await a.readCatalogue({ category: 'fake', sdkCredentials: second });
  const pdf = await b.exportPdf({ docKey: '1', docNo: 'fake', debtorCode: 'fake' });
  assert.ok(pdf.equals(Buffer.from('%PDF-offline')));
  assert.deepEqual(calls[0].request.sdkCredentials, { user: 'offline-first', password: 'secret-first & 測試' });
  assert.deepEqual(calls[1].request.sdkCredentials, second);
  assert.equal(calls[2].request.sdkCredentials, undefined);
  assert.equal(calls[2].env.WA_AC_SESSION, undefined);
  assert.deepEqual(calls[3].request.sdkCredentials, second);
  for (const { env, argv } of calls) {
    assert.deepEqual(argv, []);
    assert.ok(!['WA_AC_USER', 'WA_AC_PASSWORD', 'WA_AC_BOOK_ID', 'WA_AC_ALLOW_INVOICE'].some(k => k in env));
    assert.doesNotMatch(JSON.stringify(env), /offline-first|offline-second|secret-first|secret-second/);
  }
  assert.equal(JSON.stringify(a), '{}');
  a.close();
  await assert.rejects(a.prepareOrder({ lines: [{}] }), { code: 'SESSION_CLOSED' });
  await assert.rejects(a.matchDebtor('test'), { code: 'SESSION_CLOSED' });
  await b.prepareOrder({ lines: [{}] });
  assert.deepEqual(calls[4].request.sdkCredentials, second);
  b.close();
});
