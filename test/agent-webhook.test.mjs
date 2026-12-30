import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { createAgentWebhook, createMetaChannel } from '../agent-webhook.mjs';
import { API, PHONE_ID } from '../meta.mjs';

const phone = '15550100002';
const recipient = '+1 (555) 010-0002';
const appSecret = randomBytes(16).toString('hex');
const verifyToken = randomBytes(16).toString('hex');
const message = (id, body) => ({ id, from: phone, type: 'text', text: { body } });
function event(...messages) {
  const value = { messaging_product: 'whatsapp', metadata: { phone_number_id: PHONE_ID }, messages };
  return { object: 'whatsapp_business_account', entry: [
    { id: '2419841538763298', changes: [{ field: 'messages', value }] }
  ] };
}

async function local(t, onText, onError) {
  const server = createAgentWebhook({ appSecret, verifyToken, recipient, onText, onError });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (path, init) => fetch(base + path, { ...init, redirect: 'error' });
  async function post(payload, key = appSecret) {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const signature = createHmac('sha256', key).update(body).digest('hex');
    const res = await get('/webhook', {
      method: 'POST', headers: { 'X-Hub-Signature-256': 'sha256=' + signature }, body
    });
    assert.equal(await res.text(), res.status === 200 ? 'OK' : '');
    return res.status;
  }
  return { get, post };
}

test('agent webhook exposes only /webhook and verifies the GET challenge', async t => {
  const { get } = await local(t, () => {});
  const verify = token => get('/webhook?' + new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.challenge': '000218', 'hub.verify_token': token
  }));
  const ok = await verify(verifyToken);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '000218');
  assert.equal((await verify('wrong')).status, 403);
  assert.equal((await get('/local/status')).status, 404);
  assert.equal((await get('/webhook', { method: 'PUT' })).status, 405);
});

test('agent webhook rejects bad signatures and ignores receipts, wrong sender, account or number', async t => {
  const seen = [];
  const { post, get } = await local(t, e => seen.push(e));
  const valid = message('wamid.valid', 'Hello');
  assert.equal(await post(event(valid), 'wrong'), 403);
  assert.equal((await get('/webhook', { method: 'POST', body: JSON.stringify(event(valid)) })).status, 403);
  assert.equal(await post('{'), 400);
  assert.equal(await post({ entry: [] }), 400);
  const account = event(valid);
  account.entry[0].id = '0';
  const number = event(valid);
  number.entry[0].changes[0].value.metadata.phone_number_id = '0';
  const receipt = event();
  receipt.entry[0].changes[0].value.statuses = [{ id: 'wamid.other', status: 'delivered' }];
  for (const ignored of [
    account, number, receipt, event({ ...valid, from: '15550100003' }),
    event({ ...valid, type: 'image' }, message('wamid.blank', ' '),
      message('', 'missing ID'), message('wamid.long', 'x'.repeat(4097)))
  ]) assert.equal(await post(ignored), 200);
  assert.equal(await post(event(valid)), 200);
  assert.deepEqual(seen, [{ phone, message: 'Hello', id: 'wamid.valid' }]);
});

test('acknowledge while agent is busy and await every message in arrival order', { timeout: 5000 }, async t => {
  const started = [];
  const gate = Promise.withResolvers();
  const done = Promise.withResolvers();
  const { post } = await local(t, async e => {
    started.push(e);
    if (e.id === 'a') await gate.promise;
    if (e.id === 'c') done.resolve();
  });
  assert.equal(await post(event(message('a', '价格？'), message('b', '改成两件'))), 200);
  assert.equal(await post(event(message('c', '确认'))), 200);
  assert.deepEqual(started, [{ phone, message: '价格？', id: 'a' }]);
  gate.resolve();
  await done.promise;
  assert.deepEqual(started.map(e => e.id), ['a', 'b', 'c']);
});

test('a failed agent turn exposes no private data and does not block the next turn', { timeout: 5000 }, async t => {
  const done = Promise.withResolvers();
  const errors = [];
  const { post } = await local(t, async e => {
    if (e.id === 'bad') throw new Error(e.message + appSecret);
    done.resolve(e.message);
  }, err => { errors.push(err.message); throw new Error('ignored'); });
  assert.equal(await post(event(message('bad', 'private'), message('ok', 'next'))), 200);
  assert.equal(await done.promise, 'next');
  assert.deepEqual(errors, ['message_processing_failed']);
});

test('bound channel sends text and PDF to the same approved phone through injected transport', async () => {
  const requests = [];
  const channel = createMetaChannel({
    recipient, token: 'offline-test-only-' + randomBytes(16).toString('hex'),
    transport: async (url, options) => {
      if (url !== API) return Response.json({ id: '108' });
      const body = JSON.parse(options.body);
      requests.push(body);
      return Response.json({ messages: [{ id: 'wamid.' + body.type }] });
    }
  });
  assert.deepEqual(await channel.texts(['Hello']), { accepted: true, ids: ['wamid.text'] });
  assert.deepEqual(await channel.pdf(Buffer.from('%PDF-1.7\n%%EOF')),
    { accepted: true, mediaId: '108', id: 'wamid.document' });
  assert.deepEqual(requests.map(r => r.to), [phone, phone]);
  assert.equal(requests[1].document.id, '108');
  assert.throws(() => createMetaChannel({ recipient: '15556678471' }), /invalid_test_recipient/);
});
