import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { verifyChallenge, verifySignature, extractTexts, extractStatuses } from './webhook.mjs';
import { runSimulation } from './simulator.mjs';
import { createReplySession } from './reply.mjs';
import {createPhoneChat,hasProjectKey,checkSalesCategories} from './phone-chat.mjs';
import {readProfile} from './fixed-config.mjs';

export const port = 8787;
const address = '127.0.0.1';
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css','text/css']],
  ['/ui.js', ['ui.js','text/javascript']],
  ['/reply', ['reply.html','text/html']],
  ['/reply.js', ['reply.js','text/javascript']],
  ['/reply.css', ['reply.css','text/css']],
].map(([url, [file, mime]]) => [url, [readFileSync(new URL('./public/' + file, import.meta.url)), mime]]));

function send(res, status, body, mime = 'application/json') {
  const data = mime === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, { 'Content-Type': mime + '; charset=utf-8' });
  res.end(data);
}

async function readBody(req, limit) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new RangeError('too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function parse(raw) {
  try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(raw)); }
  catch { return null; }
}

export function createApp({ appSecret = randomBytes(32).toString('hex'), fixed=null,
  verifyToken = randomBytes(24).toString('hex'), replySession = createReplySession({createFlow:createPhoneChat,keyReady:hasProjectKey,fixed}) } = {}) {
  let runningCheck, lastCheck;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    const fail = (code, error) => send(res, code, { error });
    try {
      const localPort = req.socket.localPort;
      const host = address + ':' + localPort;
      if (req.socket.remoteAddress !== address || req.headers.host !== host) return fail(403,'local_only');
      if (req.headers.origin && req.headers.origin !== 'http://' + host) return fail(403,'origin');
      if (!req.url.startsWith('/') || req.url.startsWith('//')) return fail(400,'path');
      const url = new URL(req.url, 'http://' + host);
      if (url.host !== host) return fail(400,'path');
      const path = url.pathname;
      if (req.method === 'GET' && assets.has(path)) return send(res, 200, ...assets.get(path));
      if (path === '/webhook') {
        if (req.method === 'GET') {
          const value = verifyChallenge(url.searchParams, verifyToken);
          return value === null ? fail(403,'verification_failed') : send(res,200,value,'text/plain');
        }
        if (req.method !== 'POST') return fail(405,'method');
        const raw = await readBody(req, 256 * 1024);
        if (!verifySignature(raw, req.headers['x-hub-signature-256'], appSecret)) return fail(403,'invalid_signature');
        const payload = parse(raw);
        if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return fail(400,'invalid_event');
        // Local diagnostics only. No logging, forwarding, database or real API credentials.
        return send(res, 200, { texts: extractTexts(payload).map(m => m.text), statuses: extractStatuses(payload) });
      }
      if (req.method === 'GET' && path === '/local/status') {
        return send(res,200,{service:'uck-whatsapp-local-v1', mode:'loopback'});
      }
      if (req.method === 'GET' && path === '/local/reply') {
        if (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) return fail(403,'origin');
        return send(res,200,{...replySession.status(),lastCheck});
      }
      if (req.method === 'POST' && ['/local/run','/local/stop','/local/reply/configure','/local/reply/start','/local/reply/stop','/local/reply/check'].includes(path)) {
        if (req.headers.origin !== 'http://' + host || req.headers['x-uck-local'] !== '1'
          || req.headers['content-type']?.split(';')[0] !== 'application/json') return fail(403,'local_control');
        if (path === '/local/stop') {
          replySession.stop();
          send(res,200,{ stopped:true });
          server.close();
          return;
        }
        const input = parse(await readBody(req, 16384));
        if (path === '/local/reply/check') {
          if(input?.kind==='categories' && fixed && !fixed.pending) {
            try {return send(res,200,await checkSalesCategories());}
            catch {return fail(503,'catalogue_unavailable');}
          }
          if (!fixed?.pending) return fail(409,'not_in_preparation');
          runningCheck ??= import('./relay-check.mjs').then(m=>m.checkRelay())
            .catch(()=>({pass:false,localOnly:true})).finally(()=>{runningCheck=undefined;});
          lastCheck={...await runningCheck,completedAt:Date.now()};
          return send(res,200,{...replySession.status(),lastCheck});
        }
        if (path === '/local/reply/configure') return send(res,200,await replySession.configure(input));
        // Only cold startup can restore an opt-in profile. Manual resume after
        // a pause always starts with the reply form unarmed.
        if (path === '/local/reply/start') return send(res,200,await replySession.start({restoreMeta:false}));
        if (path === '/local/reply/stop') return send(res,200,replySession.stop('stopped',{pause:true}));
        if (!['text','receipt','invalid','verify'].includes(input?.kind)) return fail(400, 'invalid_test');
        if (input.kind === 'text' && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1000)) {
          return fail(400, 'invalid_text');
        }
        const result = await runSimulation({port:localPort, verifyToken, appSecret}, input);
        return send(res, 200, result);
      }
      return fail(404,'not_found');
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err instanceof RangeError) return fail(413,'too_large');
      return fail(500,'local_error');
    }
  });
  server.once('close', () => replySession.stop());
  if (fixed && !fixed.pending && !fixed.paused) server.once('listening',()=>void replySession.start({restoreMeta:true}));
  return server;
}

if (import.meta.main) {
  const server = createApp({fixed:readProfile()});
  server.on('error', err => {
    console.error(err.code === 'EADDRINUSE' ? 'Port 8787 already in use.' : 'Could not start local server.');
    process.exitCode = 1;
  });
  server.listen(port, address, () => console.log('Local WhatsApp test: http://' + address + ':' + port + '/'));
}
