import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { verifySignature, verifyChallenge } from './webhook.mjs';
import { sendText, PHONE_ID, phoneDigits, validText, validToken } from './meta.mjs';
import { sendTexts } from './meta-documents.mjs';
import { connectRelay } from './relay-client.mjs';
import { safeReason } from './agent-errors.mjs';

const WABA = '2419841538763298';
const testSender = '15556678471';
const REPLY = 'Hello! 👋 UCK 已收到你的 WhatsApp 测试消息。';
const lifetime = 60 * 60 * 1000;
const array = value => Array.isArray(value) ? value : [];
const exe = fileURLToPath(new URL('./.tools/cloudflared.exe', import.meta.url));
const digest = '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264';

function openTunnel(port, publish, fail) {
  if (createHash('sha256').update(readFileSync(exe)).digest('hex') !== digest) throw Error('binary');
  const child = spawn(exe, ['tunnel','--no-autoupdate','--metrics','127.0.0.1:0',
    '--url','http://127.0.0.1:' + port], {
    windowsHide:true, stdio:['ignore','pipe','pipe'],
    env: Object.fromEntries(Object.entries(process.env).filter(([key])=>
      /^(systemroot|userprofile|appdata|localappdata|homedrive|homepath|path|temp|tmp|windir|comspec)$/i.test(key)))
  });
  let capture = '';
  const parse = chunk => {
    capture = (capture + chunk.toString()).slice(-4096);
    const match = capture.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i);
    if (match) {
      publish(match[0] + '/webhook');
      capture = '';
      child.stdout.removeListener('data',parse);
      child.stderr.removeListener('data',parse);
      child.stdout.resume();
      child.stderr.resume();
    }
  };
  child.stdout.on('data',parse);
  child.stderr.on('data',parse);
  child.once('error', fail);
  child.once('exit', fail);
  return child;
}

export function createReplySession({transport = fetch, launch = openTunnel, createChat,createFlow,keyReady=()=>false,
  fixed=null, relayConnect=connectRelay} = {}) {
  let listener, tunnel, endTimer, startupTimer, epoch = 0;
  let bridge, connection='stopped';
  let state = 'stopped', url = '', verifyToken = '', expiresAt = 0, verified = false;
  let config, restoreFailed=false;
  const rememberSupported=()=>!!(fixed && !fixed.pending && !fixed.paused && fixed.verified && verified &&
    url===fixed.url && listener?.listening &&
    ['saveMeta','loadMeta','forgetMeta'].every(method=>typeof fixed[method]==='function'));
  const status = () => {
    const people = config ? [...config.people.values()] : [];
    const participants = people.map(person => ({
      last4:person.recipient.slice(-4), state:person.state, replies:person.replies,
      lastAgent:person.lastAgent, lastTools:person.lastTools?.slice(), error:person.error, code:person.code,
      stage:person.stage, reason:person.reason, fallbackDelivery:person.fallbackDelivery,
      blocked:!!person.blocked
    }));
    const current = people.find(person=>person.state==='received') ?? config?.latest;
    return {
      state:current?.state ?? state, url, verifyToken, verified, configured:!!config,
      fixed:!!fixed, pending:!!fixed?.pending, connection, expiresAt,
      metaStorageVersion:1, rememberSupported:rememberSupported(), metaSaved:!!config?.rememberMeta, restoreFailed,
      participants, last4:current?.recipient.slice(-4) ?? '', error:current?.error, code:current?.code,
      stage:current?.stage, reason:current?.reason, fallbackDelivery:current?.fallbackDelivery,
      chat:config?.mode==='chat', autoEnroll:!!config?.autoEnroll,
      replies:people.reduce((n,p)=>n+p.replies,0),
      lastAgent:current?.lastAgent, lastTools:current?.lastTools?.slice(), tunnelError:state==='error',
      openaiConfigured:keyReady(), invoice:false, invoiceUsed:false, threeTurns:false, testEnded:false
    };
  };
  function dispose(group) {
    if (!group) return;
    group.token = group.appSecret = '';
    group.controller.abort();
    for (const person of group.people.values()) {
      try {person.flow?.close();} catch { /* Still close all other readers. */ }
    }
  }
  function disarm() {
    const previous = config;
    config = undefined;
    dispose(previous);
  }
  function stop(reason='stopped',{pause=false}={}) {
    epoch++;
    bridge?.close();
    bridge=undefined;
    connection='stopped';
    clearTimeout(endTimer);
    clearTimeout(startupTimer);
    state = reason;
    disarm();
    verifyToken = url = '';
    expiresAt = 0;
    verified = false;
    restoreFailed = false;
    const old = listener;
    listener = undefined;
    if (tunnel?.exitCode === null) tunnel.kill();
    tunnel = undefined;
    if (old) { old.close(); old.closeAllConnections(); }
    if (pause && fixed && !fixed.pending) {
      // Mark the pause first. If deletion fails, even a restart cannot re-arm.
      let failed=false;
      try {fixed.setPaused(true);} catch {failed=true;}
      try {fixed.forgetMeta?.();} catch {failed=true;}
      if(failed)return {error:'storage'};
    }
    return status();
  }

  // Reserve the queue synchronously, even when several messages from a new
  // sender arrive together. One full phone number owns exactly one conversation.
  function addPerson(group,recipient) {
    const person={recipient,state:'ready',replies:0,queue:Promise.resolve(),
      seen:group.previousIds.get(recipient) ?? new Set()};
    group.previousIds.delete(recipient);
    group.people.set(recipient,person);
    group.latest ??= person;
    return person;
  }
  async function openChat(group,person) {
    const {recipient}=person;
    if (createFlow) {
      const flow=await createFlow({
        data:{mode:'chat'}, recipient, token:group.token, transport:guardedTransport(group,person),
        signal:group.controller.signal
      });
      if (group.controller.signal.aborted || typeof flow?.turn!=='function' || flow.invoice) {
        flow?.close?.();
        throw Error('Invalid or inactive chat');
      }
      person.flow=flow;
    } else {
      person.respond=createChat?.(recipient);
      if (typeof person.respond!=='function') throw Error('Missing responder');
    }
  }
  async function configure(data,restoring=false) {
    if (!listener?.listening || state === 'starting') return {error:'offline'};
    const mode = data?.mode ?? 'hello';
    // A cached page or a direct management POST must never enable test-book writes.
    if (mode==='invoice' || data?.enableInvoice) return {error:'invoice_disabled'};
    if (!['hello','chat'].includes(mode) || data?.threeTurns) return {error:'mode'};
    const autoEnroll=data?.autoEnroll===true;
    if (data?.autoEnroll!==undefined && typeof data.autoEnroll!=='boolean') return {error:'mode'};
    if (data?.rememberMeta!==undefined && typeof data.rememberMeta!=='boolean') return {error:'storage'};
    const rememberMeta=data?.rememberMeta===true;
    if (rememberMeta && (!autoEnroll || !rememberSupported())) return {error:'storage'};
    if (autoEnroll && mode!=='chat') return {error:'mode'};
    if (autoEnroll && (data.recipient!==undefined || data.recipients!==undefined)) return {error:'recipients'};
    if (data?.recipients !== undefined && data.recipient !== undefined) return {error:'recipients'};
    const list = autoEnroll ? [] : data?.recipients === undefined ? [data?.recipient] : data.recipients;
    if (!Array.isArray(list) || (!autoEnroll && list.length<1) || list.length>(mode==='chat'?5:1)) return {error:'recipients'};
    const numbers = Array.from(list,phoneDigits);
    if (numbers.some(n=>!n || n===testSender) || new Set(numbers).size!==numbers.length)
      return {error:'recipients'};
    const secret = typeof data.appSecret==='string' ? data.appSecret.trim() : '';
    const token = typeof data.token==='string' ? data.token.trim() : '';
    if (!validToken(token) || !/^[a-f0-9]{32}$/i.test(secret)) return {error:'input'};
    if (autoEnroll && !createFlow && !createChat) return {error:'chat'};
    if (autoEnroll && createFlow && !keyReady()) return {error:'openai_key'};

    // Build all conversations privately. A rejected replacement leaves the original roster intact.
    const before=config, tag=epoch;
    const next={mode,autoEnroll,rememberMeta,appSecret:secret,token,controller:new AbortController(),
      people:new Map(),previousIds:new Map()};
    // Re-arming clears conversations, but a delayed redelivery is not a new question.
    if (autoEnroll && before) {
      for (const [phone,person] of before.people) next.previousIds.set(phone,new Set(person.seen));
    }
    try {
      for (const recipient of numbers) {
        const person=addPerson(next,recipient);
        if(mode==='hello') continue;
        await openChat(next,person);
        if(tag!==epoch || config!==before) {dispose(next);return {error:'offline'};}
      }
    } catch(e) {
      dispose(next);
      return {error:e?.code==='openai_key'?'openai_key':'chat'};
    }
    for (const person of next.people.values()) {
      // Preserve only recent delivery IDs for unchanged senders, never their old history.
      person.seen = new Set(before?.people.get(person.recipient)?.seen);
    }
    // Commit only after all validation and setup. A failed write/delete must not
    // replace the running configuration or discard its conversations.
    try {
      if (rememberMeta) {
        if (!restoring) fixed.saveMeta({appSecret:secret,token,waba:WABA,phoneId:PHONE_ID});
      } else if (fixed && !fixed.pending && url===fixed.url) {
        fixed.forgetMeta?.();
      }
    } catch {
      dispose(next);
      return {error:'storage'};
    }
    disarm();
    next.armedAt=Math.floor(Date.now()/1000);
    config=next;
    restoreFailed=false;
    return status();
  }

  async function restoreSaved() {
    if (!rememberSupported()) return;
    try {
      const saved=fixed.loadMeta();
      if (saved===null) return;
      if (saved.waba!==WABA || saved.phoneId!==PHONE_ID) throw Error('Wrong account');
      // No supplied mode, recipients or options from disk may change this scope.
      const result=await configure({mode:'chat',autoEnroll:true,rememberMeta:true,
        appSecret:saved.appSecret,token:saved.token},true);
      restoreFailed=!!result.error;
    } catch {restoreFailed=true;}
  }

  function guardedTransport(active,person) {
    return (url,options) => {
      if (active!==config || active.controller.signal.aborted) throw Error('inactive');
      const body=JSON.parse(options.body);
      if(body.to!==person.recipient || body.type!=='text') throw Error('invalid_destination');
      return transport(url,{...options,signal:active.controller.signal});
    };
  }
  function finish(active,person,result) {
    if (active!==config) return;
    active.latest=person;
    if(result.accepted) {
      person.replies++;
      person.resultId=result.ids.at(-1);
    }
    person.code=Number.isSafeInteger(result.code)?result.code:undefined;
    if (active.autoEnroll && person.code===131030) person.blocked=true;
    person.error=result.error ?? (result.accepted?undefined:'provider');
    person.state=person.error?'failed':'accepted';
  }
  async function answer(active,person) {
    const result=await sendText({token:active.token,recipient:person.recipient,text:REPLY},guardedTransport(active,person));
    active.token='';
    finish(active,person,{...result,ids:[result.id]});
  }
  async function chatTurn(active,person,text,metadata) {
    if (active!==config || person.blocked) return;
    person.state='received';
    person.resultId=person.error=person.code=person.lastAgent=person.lastTools=undefined;
    person.stage=person.reason=person.fallbackDelivery=undefined;
    try {
      if (!person.flow && !person.respond) await openChat(active,person);
      if (active!==config) return;
      if (person.flow) {
        const result=await person.flow.turn({message:text,...metadata});
        if (active!==config) return;
        person.lastAgent=['General Agent','Sales Agent'].includes(result.agent)?result.agent:undefined;
        person.lastTools=['list_categories','read_catalogue','get_products'].filter(name=>result.tools?.includes(name));
        if (result.error==='openai') {
          person.reason=safeReason(result.reason);
          person.stage=['general','sales'].includes(result.stage)?result.stage:undefined;
          person.fallbackDelivery=result.textAccepted?'accepted':'failed';
        }
        finish(active,person,{accepted:result.textAccepted,ids:result.textIds,code:result.code,
          error:result.error==='openai'?'openai':result.error?'chat':undefined});
        return;
      }
      const messages=await person.respond(text);
      if (active!==config) return;
      if (!Array.isArray(messages) || messages.some(body=>!validText(body) ||
          [active.token,active.appSecret,verifyToken].some(secret=>body.includes(secret)))) {
        throw Error('invalid_reply');
      }
      const result=await sendTexts({token:active.token,recipient:person.recipient,messages},guardedTransport(active,person));
      finish(active,person,result);
    } catch {
      finish(active,person,{accepted:false,error:'chat'});
    }
  }

  function processEvent(payload,active) {
    if (active!==config) return;
    for (const entry of array(payload?.entry)) {
      if (entry?.id!==WABA) continue;
      for (const change of array(entry.changes)) {
        const v=change?.value;
        if (change?.field!=='messages' || v?.messaging_product!=='whatsapp' ||
            v?.metadata?.phone_number_id!==PHONE_ID) continue;
        for (const item of array(v.statuses)) {
          const person=active.people.get(item?.recipient_id);
          if (!person?.resultId || item.id!==person.resultId) continue;
          // A receipt for the apology describes delivery only. Keep the original processing error.
          const field=person.fallbackDelivery?'fallbackDelivery':'state';
          if (item.status==='read' && ['accepted','delivered'].includes(person[field])) person[field]='read';
          if (item.status==='delivered' && person[field]==='accepted') person[field]='delivered';
          if (item.status==='failed' && person[field]==='accepted') {
            person[field]='failed';
            if (field==='state') person.error='provider';
            if (Number.isSafeInteger(item.errors?.[0]?.code)) person.code=item.errors[0].code;
            if (active.autoEnroll && person.code===131030) person.blocked=true;
          }
        }
        for (const msg of array(v.messages)) {
          const from=msg?.from;
          // Only a signed individual text for this test WABA and sender can open a chat.
          // Do not use display names, contacts, forwarded context or status callbacks for routing.
          if (!active.token || !from || phoneDigits(from)!==from || from===testSender ||
              msg.group_id!=null || v.group_id!=null || msg.recipient_type==='group' || v.recipient_type==='group' ||
              msg.type!=='text' || !validText(msg.text?.body) ||
              typeof msg.id!=='string' || !msg.id.trim() ||
              !/^\d{10}$/.test(msg.timestamp) || Number(msg.timestamp)<active.armedAt-5 ||
              Number(msg.timestamp)>Date.now()/1000+60) continue;
          let person=active.people.get(from);
          if (!person && active.autoEnroll && !active.previousIds.get(from)?.has(msg.id)) {
            person=addPerson(active,from);
          }
          if (!person || person.blocked || person.seen.has(msg.id)) continue;
          if (active.mode==='chat') {
            person.seen.add(msg.id);
            // Bound memory for long-running tests without limiting the number of turns.
            if(person.seen.size>4096) person.seen.delete(person.seen.values().next().value);
            const metadata={receivedAt:Date.now(),timestamp:Number(msg.timestamp),id:msg.id};
            const text=msg.text.body;
            person.queue=person.queue.then(()=>chatTurn(active,person,text,metadata));
          } else if (person.state==='ready' && msg.text.body.trim().toLowerCase()==='hello') {
            person.state='received';
            person.seen.add(msg.id);
            void answer(active,person);
          }
        }
      }
    }
  }

  // The public origin is a separate listener. No admin, stop, simulation or static route is mounted here.
  async function handle(req,res) {
    const reply = (status,body='') => {
      res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      res.end(body);
    };
    try {
      if (req.socket.remoteAddress !== '127.0.0.1' || req.url.split('?')[0] !== '/webhook') return reply(404);
      if (req.method === 'GET') {
        const params = new URL(req.url,'http://127.0.0.1').searchParams;
        const challenge = verifyChallenge(params,verifyToken);
        if (challenge === null) return reply(403);
        if (!challenge.startsWith('uck-probe-')) {
          if (fixed && !fixed.pending) fixed.setVerified();
          verified = true;
        }
        return reply(200,challenge);
      }
      if (req.method !== 'POST') return reply(405);
      const active = config;
      if (!active || !req.headers['x-hub-signature-256']) return reply(403);
      let size=0;
      const parts=[];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 256 * 1024) return reply(413);
        parts.push(chunk);
      }
      const raw = Buffer.concat(parts);
      if (active !== config || !verifySignature(raw,req.headers['x-hub-signature-256'],active.appSecret)) return reply(403);
      const payload = JSON.parse(raw.toString('utf8'));
      if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return reply(400);
      reply(200,'OK');
      processEvent(payload,active);
    } catch { if (!res.headersSent) reply(400); }
  }

  async function start({localOnly=false,restoreMeta=true}={}) {
    if (listener || fixed?.pending) return status();
    const tag = ++epoch;
    state = 'starting';
    verifyToken = fixed?.verifyToken ?? randomBytes(24).toString('hex');
    if(!fixed) {
      expiresAt = Date.now()+lifetime;
      endTimer = setTimeout(()=>stop('expired'), lifetime);
      endTimer.unref();
    }
    const fail = () => { if (tag === epoch) stop('error'); };
    try {
      listener = createServer(handle);
      listener.listen(0,'127.0.0.1');
      await once(listener,'listening');
      if (tag !== epoch) return status();
      listener.on('error',fail);
      if (localOnly) { state = 'ready'; return status(); }
      if (fixed) {
        url=fixed.url;
        verified=fixed.verified;
        state='ready';
        if(fixed.paused) {
          // A previous pause may have failed to erase the file. Never clear its
          // marker until erasure succeeds, and always resume without credentials.
          fixed.forgetMeta?.();
          fixed.setPaused(false);
        } else if (restoreMeta) {
          await restoreSaved();
          if (tag!==epoch) return status();
        }
        bridge=relayConnect({url,key:fixed.key,port:listener.address().port,
          onState(value) {
            if(tag!==epoch)return;
            connection=value;
            if(value==='stopped')stop();
          },
          // Only the verified GET handler above can persist verification.
          onVerified() {}
        });
        return status();
      }
      startupTimer = setTimeout(fail, 45000);
      tunnel = launch(listener.address().port, published => {
        if (tag !== epoch) return;
        clearTimeout(startupTimer);
        url = published;
        state = 'ready';
      },fail);
    } catch { fail(); }
    return status();
  }
  return { start, stop, configure:data=>configure(data), status, get port() {return listener?.address()?.port;} };
}
