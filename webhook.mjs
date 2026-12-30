import { createHmac, timingSafeEqual } from 'node:crypto';

// Compare the GET verification token without echoing it or logging the request URL.
function same(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function verifyChallenge(params, token) {
  const names = ['hub.mode', 'hub.verify_token', 'hub.challenge'];
  if (names.some(key => params.getAll(key).length !== 1)) return null;
  if (params.get('hub.mode') !== 'subscribe' || !same(params.get('hub.verify_token'), token)) return null;
  return params.get('hub.challenge') || null;
}

export function verifySignature(raw, signature, appSecret) {
  if (!appSecret || typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', appSecret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

const array = value => Array.isArray(value) ? value : [];
function* messageChanges(event) {
  if (event?.object !== 'whatsapp_business_account') return;
  for (const entry of array(event.entry)) {
    for (const change of array(entry?.changes)) {
      if (change?.field !== 'messages' || !change.value) continue;
      if (change.value.messaging_product && change.value.messaging_product !== 'whatsapp') continue;
      yield change.value;
    }
  }
}

export function extractTexts(event) {
  const texts = [];
  for (const value of messageChanges(event)) {
    for (const message of array(value.messages)) {
      const text = message?.text?.body;
      if (message?.type === 'text' && typeof text === 'string' && text.trim()) {
        texts.push({ id: message.id, text });
      }
    }
  }
  return texts;
}

export function extractStatuses(event) {
  return [...messageChanges(event)].flatMap(v => array(v.statuses))
    .map(item => item?.status).filter(s => typeof s === 'string');
}
