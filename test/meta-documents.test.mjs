import test from 'node:test';
import assert from 'node:assert/strict';
import { API } from '../meta.mjs';
import { sendTexts, sendInvoicePdf, uploadPdf, sendDocument } from '../meta-documents.mjs';

const token = 'offline-only-test-token-never-sent';
const contact = { token, recipient: '+1 (555) 010-0002' };
const pdf = Buffer.from('%PDF-1.7\n%\xff\x00\x80\n%%EOF', 'latin1');
const invoice = { ...contact, pdf, filename: 'INV 00002.pdf' };
const accepted = id => Response.json({ messages: [{ id }] });

test('send one or two WhatsApp replies sequentially with IDs in original order', async () => {
  const texts = [];
  const messages = ['货品已找到。', '需要多少？'];
  let active = false;
  const result = await sendTexts({ ...contact, messages }, async (url, options) => {
    assert.equal(active, false);
    active = true;
    assert.equal(url, API);
    texts.push(JSON.parse(options.body).text.body);
    await Promise.resolve();
    active = false;
    return accepted('wamid.' + texts.length);
  });
  assert.deepEqual(texts, messages);
  assert.deepEqual(result, { accepted: true, ids: ['wamid.1', 'wamid.2'] });
  assert.deepEqual(await sendTexts({ ...contact, messages: ['Hi'] }, async () => accepted('wamid.hi')),
    { accepted: true, ids: ['wamid.hi'] });
});

test('reject malformed message sets and incomplete PDF requests before any transport call', async () => {
  let calls = 0;
  const transport = async () => { calls++; };
  for (const messages of [[], ['1','2','3'], ['Hi',' '], ['Hi', 42], 'Hi', ['Hi', 'x'.repeat(4097)]]) {
    assert.equal((await sendTexts({ ...contact, messages }, transport)).error, 'input');
  }
  for (const bad of [{ token: '' }, { recipient: '' }, { pdf: Buffer.from('<html>') },
                     { filename: 'bad.png' }, { filename: '../secret.pdf' }, { filename: 'C:\\file.pdf' }]) {
    assert.equal((await sendInvoicePdf({ ...invoice, ...bad }, transport)).error, 'input');
  }
  assert.equal((await sendDocument({ ...contact, mediaId: ' ' }, transport)).error, 'input');
  assert.equal(calls, 0);
});

test('allow 4096 characters in each outbound message without truncation', async () => {
  const messages = ['a'.repeat(4096), '货'.repeat(4096)];
  const sent = [];
  const result = await sendTexts({ ...contact, messages }, async (url, options) => {
    sent.push(JSON.parse(options.body).text.body);
    return accepted('wamid.' + sent.length);
  });
  assert.equal(result.accepted, true);
  assert.deepEqual(sent, messages);
});

test('text send stops on first failure, preserving only accepted message IDs', async () => {
  const input = { ...contact, messages: ['Hello', 'There'] };
  let calls = 0;
  const fail = () => Response.json({ error: { code: 190, message: token } }, { status: 400 });
  const first = await sendTexts(input, async () => { calls++; return fail(); });
  assert.deepEqual(first, { accepted: false, error: 'provider', code: 190, ids: [] });
  assert.equal(calls, 1);
  const second = await sendTexts(input, async () => ++calls === 2 ? accepted('wamid.first') : fail());
  assert.deepEqual(second, { accepted: false, error: 'provider', code: 190, ids: ['wamid.first'] });
  assert.equal(calls, 3);
});

test('upload the original PDF bytes and send that media ID with the saved filename', async () => {
  const calls = [];
  const result = await sendInvoicePdf(invoice, async (url, options) => {
    calls.push({ url, ...options });
    return calls.length === 1 ? Response.json({ id: '9007199254740993' }) : accepted('wamid.document');
  });
  assert.deepEqual(result, { accepted: true, mediaId: '9007199254740993', id: 'wamid.document' });
  assert.equal(calls.length, 2);
  for (const request of calls) {
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, 'Bearer ' + token);
  }
  const [upload, send] = calls;
  assert.equal(upload.url, API.replace(/messages$/, 'media'));
  assert.equal(upload.headers['Content-Type'], undefined);
  assert.ok(upload.body instanceof FormData);
  assert.equal(upload.body.get('messaging_product'), 'whatsapp');
  assert.equal(upload.body.get('type'), 'application/pdf');
  const file = upload.body.get('file');
  assert.equal(file.name, invoice.filename);
  assert.equal(file.type, 'application/pdf');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
  assert.equal(send.url, API);
  assert.equal(send.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(send.body), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '15550100002',
    type: 'document', document: { id: result.mediaId, filename: invoice.filename }
  });
});

test('missing media ID, provider rejection, or transport error prevents document send', async () => {
  for (const response of [
    Response.json({ id: ' ' }), Response.json({}), Response.json({ id: token }),
    Response.json({ error: { code: 190, message: token }, id: '123' }, { status: 400 })
  ]) {
    let calls = 0;
    const result = await sendInvoicePdf(invoice, async () => { calls++; return response; });
    assert.equal(calls, 1);
    assert.equal(result.accepted, false);
    assert.equal(result.error, 'provider');
    assert.equal(JSON.stringify(result).includes(token), false);
  }
  assert.deepEqual(await uploadPdf(invoice, async () => { throw Error(token); }),
    { accepted: false, error: 'unknown' });
});

test('upload alone never implies document acceptance; preserve media ID on message error', async () => {
  const result = await sendInvoicePdf(invoice, async url => url === API ?
    Response.json({ error: { code: 123, message: token } }, { status: 400 }) : Response.json({ id: '493' }));
  assert.deepEqual(result, { accepted: false, mediaId: '493', error: 'provider', code: 123 });
  assert.deepEqual(await sendDocument({ ...contact, mediaId: '493' }, async () => Response.json({ id: '493' })),
    { accepted: false, error: 'provider' });
});
