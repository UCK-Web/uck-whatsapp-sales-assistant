import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { createApp } from '../server.mjs';
import { extractTexts } from '../webhook.mjs';

const appSecret = randomBytes(32).toString('hex');
const verifyToken = randomBytes(24).toString('hex');
let server;
let endpoint;

before(async () => {
  server = createApp({ appSecret, verifyToken });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  endpoint = 'http://127.0.0.1:' + server.address().port + '/webhook';
});

after(async () => {
  if (server?.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

function signature(body) {
  return 'sha256=' + createHmac('sha256', appSecret).update(body).digest('hex');
}

function post(body, signed) {
  const headers = { 'Content-Type': 'application/json' };
  if (signed !== undefined) headers['X-Hub-Signature-256'] = signed;
  return fetch(endpoint, { method: 'POST', headers, body, redirect: 'error' });
}

const challenge = {
  'hub.mode': 'subscribe',
  'hub.verify_token': verifyToken,
  'hub.challenge': '001234',
};

test('GET returns the exact challenge string, including leading zeroes', async () => {
  const response = await fetch(endpoint + '?' + new URLSearchParams(challenge), { redirect: 'error' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), challenge['hub.challenge']);
});

test('GET rejects a wrong mode, invalid token, or missing challenge', async () => {
  for (const [key, value] of [
    ['hub.mode', 'unsubscribe'],
    ['hub.verify_token', 'wrong'],
    ['hub.verify_token', null],
    ['hub.challenge', null],
  ]) {
    const params = new URLSearchParams(challenge);
    if (value === null) params.delete(key);
    else params.set(key, value);
    const response = await fetch(endpoint + '?' + params, { redirect: 'error' });
    assert.equal(response.status >= 400 && response.status < 500, true, key);
    await response.text();
  }
});

function change(payload) {
  return {
    field: 'messages',
    value: {
      messaging_product: 'whatsapp',
      metadata: { phone_number_id: '10001', display_phone_number: '15550100001' },
      ...payload,
    },
  };
}

function message(id, body) {
  return {
    from: '15550100002', id: 'wamid.' + id, timestamp: '1700000000',
    type: 'text', text: { body },
  };
}

const receipt = change({ statuses: [{ id: 'wamid.sent', status: 'delivered' }] });
const batch = {
  object: 'whatsapp_business_account',
  entry: [
    { id: '100', changes: [receipt, change({ messages: [
      message('one', '你好，请问有货吗？'),
      { id: 'wamid.image', from: '15550100002', type: 'image', image: { id: '123' } },
      message('two', 'Hello'),
    ] })] },
    { id: '101', changes: [change({ messages: [message('three', 'Terima kasih')] })] },
  ],
};
const body = JSON.stringify(batch, null, 2) + '\n';

test('extractTexts reads texts across entries and changes in order, ignoring statuses and images', () => {
  assert.deepEqual(extractTexts(batch).map(item => item.text), [
    '你好，请问有货吗？', 'Hello', 'Terima kasih',
  ]);
});

test('POST accepts signed raw UTF-8, including indentation and trailing whitespace', async () => {
  const response = await post(body, signature(body));
  assert.equal(response.status, 200);
  await response.text();
});

test('POST acknowledges a receipt without counting it as inbound text', async () => {
  const data = { object: batch.object, entry: [{ id: '100', changes: [receipt] }] };
  assert.deepEqual(extractTexts(data), []);
  const raw = JSON.stringify(data);
  const response = await post(raw, signature(raw));
  assert.equal(response.status, 200);
  await response.text();
});

test('POST rejects missing, malformed and non-matching signatures', async () => {
  for (const invalid of [undefined, 'sha256=bogus', signature(body.trimEnd())]) {
    const response = await post(body, invalid);
    assert.equal(response.status, 403);
    await response.text();
  }
});

test('POST authenticates before parsing and rejects signed malformed JSON', async () => {
  const malformed = '{"entry":';
  for (const [header, status] of [[signature(body), 403], [signature(malformed), 400]]) {
    const response = await post(malformed, header);
    assert.equal(response.status, status);
    await response.text();
  }
});
