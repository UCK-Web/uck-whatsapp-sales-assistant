import { API, phoneDigits, sendText, validText, validToken } from './meta.mjs';

const mediaApi = new URL('media', API).href;
const pdfType = 'application/pdf';
const invalid = () => ({ accepted: false, error: 'input' });
const validId = id => typeof id === 'string' && /^\S+$/.test(id);
const validName = name => typeof name === 'string' && /^[^\x00-\x1f\x7f"\\/]+\.pdf$/i.test(name);

// Check the complete set before sending any part. Keep the same limit as sendText.
export async function sendTexts({ token, recipient, messages }, transport = fetch) {
  const ids = [];
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 2) {
    return { ...invalid(), ids };
  }
  const texts = [...messages];
  if (!texts.every(validText)) {
    return { ...invalid(), ids };
  }
  for (const text of texts) {
    const result = await sendText({ token, recipient, text }, transport);
    if (!result.accepted) return { ...result, ids };
    if (!validId(result.id) || result.id.includes(token)) {
      return { accepted: false, error: 'provider', ids };
    }
    ids.push(result.id);
  }
  return { accepted: true, ids };
}

// Meta accepts uploads and document messages separately. Only return identifiers
// and numeric error codes, never the response body, request headers or exceptions.
async function post(url, token, body, transport) {
  const headers = { Authorization: 'Bearer ' + token };
  if (typeof body === 'string') headers['Content-Type'] = 'application/json';
  try {
    const res = await transport(url, { method: 'POST', redirect: 'error', headers, body });
    const data = await res.json();
    const id = url === mediaApi ? data?.id : data?.messages?.[0]?.id;
    if (res.ok && !data?.error && validId(id) && !id.includes(token)) return { accepted: true, id };
    const code = data?.error?.code;
    return { accepted: false, error: 'provider', ...(Number.isSafeInteger(code) ? { code } : {}) };
  } catch {
    return { accepted: false, error: 'unknown' };
  }
}

export async function uploadPdf({ token, pdf, filename = 'invoice.pdf' }, transport = fetch) {
  if (!validToken(token) || !validName(filename) || !(pdf instanceof Uint8Array) ||
      Buffer.from(pdf.subarray(0, 5)).toString('latin1') !== '%PDF-') return invalid();
  // Preserve AutoCount's bytes. fetch supplies the multipart boundary.
  const form = new FormData();
  form.set('messaging_product', 'whatsapp');
  form.set('type', pdfType);
  form.set('file', new Blob([pdf], { type: pdfType }), filename);
  return post(mediaApi, token, form, transport);
}

export async function sendDocument({ token, recipient, mediaId, filename = 'invoice.pdf' }, transport = fetch) {
  const to = phoneDigits(recipient);
  if (!validToken(token) || !to || !validId(mediaId) || !validName(filename)) return invalid();
  const body = JSON.stringify({
    messaging_product: 'whatsapp', recipient_type: 'individual', to,
    type: 'document', document: { id: mediaId, filename }
  });
  return post(API, token, body, transport);
}

export async function sendInvoicePdf({ token, recipient, pdf, filename }, transport = fetch) {
  if (!phoneDigits(recipient)) return invalid();
  const upload = await uploadPdf({ token, pdf, filename }, transport);
  if (!upload.accepted) return upload;
  const mediaId = upload.id;
  const sent = await sendDocument({ token, recipient, mediaId, filename }, transport);
  return { ...sent, mediaId };
}
