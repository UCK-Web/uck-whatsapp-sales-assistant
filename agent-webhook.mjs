import { createServer } from 'node:http';
import { verifyChallenge, verifySignature } from './webhook.mjs';
import { PHONE_ID, phoneDigits, validText } from './meta.mjs';
import { sendInvoicePdf, sendTexts } from './meta-documents.mjs';

// Same test account and sender as the original one-shot Hello listener.
const WABA = '2419841538763298';
const testSender = '15556678471';
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const array = value => Array.isArray(value) ? value : [];

function testRecipient(recipient) {
  const phone = phoneDigits(recipient);
  if (!phone || phone === testSender) throw new TypeError('invalid_test_recipient');
  return phone;
}

// The approved destination is fixed at setup. No message or tool can override it.
export function createMetaChannel({ token, recipient, transport = fetch }) {
  const contact = { token, recipient: testRecipient(recipient) };
  return {
    texts: messages => sendTexts({ ...contact, messages }, transport),
    pdf: pdf => sendInvoicePdf({ ...contact, pdf }, transport)
  };
}

function eligibleTexts(payload, phone) {
  const events = [];
  for (const entry of payload.entry) {
    if (entry?.id !== WABA) continue;
    for (const change of array(entry.changes)) {
      const value = change?.value;
      if (change?.field !== 'messages' || value?.messaging_product !== 'whatsapp' ||
          value.metadata?.phone_number_id !== PHONE_ID) continue;
      for (const item of array(value.messages)) {
        if (item?.from !== phone || item.type !== 'text' || !validText(item.text?.body) ||
            typeof item.id !== 'string' || !item.id.trim()) continue;
        events.push({ phone, message: item.text.body, id: item.id });
      }
    }
  }
  return events;
}

async function readPacket(req, appSecret, phone) {
  try {
    const signature = req.headers['x-hub-signature-256'];
    if (!signature) return { status: 403 };
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 256 * 1024) return { status: 413 };
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    if (!verifySignature(raw, signature, appSecret)) return { status: 403 };
    const payload = JSON.parse(raw.toString('utf8'));
    if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
      return { status: 400 };
    }
    return { status: 200, events: eligibleTexts(payload, phone) };
  } catch {
    return { status: 400 };
  }
}

export function createAgentWebhook({ appSecret, verifyToken, recipient, onText, onError }) {
  const phone = testRecipient(recipient);
  if (typeof appSecret !== 'string' || !appSecret.trim() ||
      typeof verifyToken !== 'string' || !verifyToken.trim() ||
      typeof onText !== 'function') throw new TypeError('invalid_webhook_configuration');
  let queue = Promise.resolve();
  return createServer(async (req, res) => {
    function reply(status, body = '') {
      res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(body);
    }
    if (!loopback.has(req.socket.remoteAddress) || req.url.split('?')[0] !== '/webhook') {
      return reply(404);
    }
    if (req.method === 'GET') {
      const params = new URL(req.url, 'http://127.0.0.1').searchParams;
      const challenge = verifyChallenge(params, verifyToken);
      return challenge === null ? reply(403) : reply(200, challenge);
    }
    if (req.method !== 'POST') return reply(405);

    // Reserve each request's position on arrival, even if a later body finishes
    // first. Acknowledge after validation without waiting for agent execution.
    const packet = readPacket(req, appSecret, phone);
    queue = queue.then(async () => {
      const { events = [] } = await packet;
      for (const event of events) {
        try {
          await onText(event);
        } catch {
          try { await onError?.(new Error('message_processing_failed')); }
          catch { /* A failing error handler must not stop later messages. */ }
        }
      }
    });
    const { status } = await packet;
    reply(status, status === 200 ? 'OK' : '');
  });
}
