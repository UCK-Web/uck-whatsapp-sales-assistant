import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { request } from 'node:http';

// All addresses, senders, ids and keys belong to this simulation only.
function makePayload(text, receipt) {
  const ref = { id: 'wamid.local.' + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)) };
  const value = {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15550100001', phone_number_id: '10001' },
  };
  if (receipt) value.statuses = [{ ...ref, recipient_id: '15550100002', status: 'delivered' }];
  else value.messages = [{ ...ref, from: '15550100002', type: 'text', text: { body: text } }];
  return { object: 'whatsapp_business_account', entry: [{ id: '10002', changes: [{ field: 'messages', value }] }] };
}

// Real HTTP round trip, no external destination or redirect; never forward a browser-supplied URL.
function loopback(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method, path, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', b => chunks.push(b));
      res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function runSimulation({ port, appSecret, verifyToken }, input) {
  const { kind, text } = input;
  const challenge = '0' + randomInt(100000, 1000000);
  const get = kind === 'verify';
  const method = get ? 'GET' : 'POST';
  let path = '/webhook';
  let body, sample;
  const headers = {};
  if (get) {
    sample = { 'hub.mode': 'subscribe', 'hub.challenge': challenge };
    path += '?' + new URLSearchParams({ ...sample, 'hub.verify_token': verifyToken });
  } else {
    sample = makePayload(kind === 'invalid' ? 'Signature check' : text, kind === 'receipt');
    body = Buffer.from(JSON.stringify(sample));
    headers['Content-Type'] = 'application/json';
    const secret = kind === 'invalid' ? randomUUID() : appSecret;
    headers['X-Hub-Signature-256'] = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  }
  const { status, raw } = await loopback(port, method, path, headers, body);
  const response = get ? raw : JSON.parse(raw);
  let pass = status === 200;
  if (kind === 'verify') pass &&= response === challenge;
  if (kind === 'invalid') pass = status === 403 && response.error === 'invalid_signature';
  if (kind === 'receipt') pass &&= response.statuses?.[0] === 'delivered' && response.texts?.length === 0;
  if (kind === 'text') pass &&= response.texts?.length === 1 && response.texts[0] === text;
  return { kind, method, status, pass, sample, response };
}
