// This file is the only code intended for the Worker. No customer records or
// credentials are stored here. Only a SHA-256 digest of the local key is bound.
const maxBytes = 256 * 1024;
const text = (status, body='') => new Response(body, {status, headers:{
  'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store',
  'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'
}});
async function authorized(key, digest) {
  if (!/^[a-f0-9]{64}$/.test(key || '') || !/^[a-f0-9]{64}$/.test(digest || '')) return false;
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key)));
  let mismatch = 0;
  for (let i=0; i<actual.length; i++) mismatch |= actual[i] ^ parseInt(digest.slice(i*2,i*2+2),16);
  return mismatch === 0;
}
function bytes64(data) {
  let payload='';
  for (let i=0;i<data.length;i+=0x2000) payload+=String.fromCharCode(...data.subarray(i,i+0x2000));
  return btoa(payload);
}
async function readLimited(request) {
  if (!request.body) return new Uint8Array();
  const reader=request.body.getReader(), chunks=[];
  let size=0;
  for (;;) {
    const {done,value}=await reader.read();
    if (done) break;
    size+=value.length;
    if (size>maxBytes) {await reader.cancel().catch(()=>{});return null;}
    chunks.push(value);
  }
  const bytes=new Uint8Array(size);
  let offset=0;
  for (const chunk of chunks) {bytes.set(chunk,offset);offset+=chunk.length;}
  return bytes;
}

export default {
  async fetch(request,env) {
    try {
      const url=new URL(request.url);
      if(url.protocol!=='https:' || url.hostname!==env.WEBHOOK_HOST) return text(404);
      const relay=()=>env.RELAY.get(env.RELAY.idFromName('whatsapp'));
      if(url.pathname==='/connect') {
        if(request.method!=='GET' || url.search || request.headers.get('Upgrade')?.toLowerCase()!=='websocket') return text(404);
        const protocols=(request.headers.get('Sec-WebSocket-Protocol')||'').split(',').map(s=>s.trim());
        if(protocols.length!==2 || protocols[0]!=='uck-v1' || !protocols[1].startsWith('auth.') ||
          !await authorized(protocols[1].slice(5),env.RELAY_KEY_HASH)) return text(403);
        // Don't forward the presented credential into the Durable Object.
        return await relay().fetch('https://internal/connect',{headers:{Upgrade:'websocket','Sec-WebSocket-Protocol':'uck-v1'}});
      }
      if(url.pathname!=='/webhook') return text(404);
      const method=request.method;
      let frame;
      if(method==='GET') {
        const p=url.searchParams;
        if(url.search.length>4096 || ['hub.mode','hub.verify_token','hub.challenge'].some(n=>p.getAll(n).length!==1) ||
           p.get('hub.mode')!=='subscribe' || !p.get('hub.challenge') || p.get('hub.challenge').length>1024 ||
           !await authorized(p.get('hub.verify_token'),env.VERIFY_HASH)) return text(403);
        frame={method,query:url.search};
      } else if(method==='POST') {
        const signature=request.headers.get('x-hub-signature-256');
        if(!/^sha256=[0-9a-f]{64}$/i.test(signature||''))return text(403);
        if(Number(request.headers.get('content-length'))>maxBytes)return text(413);
        const bytes=await readLimited(request);
        if(!bytes)return text(413);
        if(!bytes.length)return text(400);
        // Don't parse or re-serialize the body before local Meta signature verification.
        frame={method,signature,body:bytes64(bytes)};
      } else return text(405);
      return await relay().fetch('https://internal/event',{method:'POST',body:JSON.stringify(frame)});
    } catch { return text(503); }
  }
};

// One hibernating WebSocket to the PC. No database writes and no message queue.
// An offline or unresponsive PC must never cause an unprocessed event to get 200.
export class WebhookRelay {
  constructor(ctx) {
    this.ctx=ctx;
    this.pending=new Map();
    ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair('ping','pong'));
  }
  async fetch(request) {
    const path=new URL(request.url).pathname;
    if(path==='/connect' && request.headers.get('Upgrade')?.toLowerCase()==='websocket') {
      const [client,server]=Object.values(new WebSocketPair());
      for(const old of this.ctx.getWebSockets()) {
        this.drop(old);
        try {old.close(4001,'Replaced');} catch {}
      }
      this.ctx.acceptWebSocket(server);
      return new Response(null,{status:101,webSocket:client,headers:{'Sec-WebSocket-Protocol':'uck-v1'}});
    }
    if(path!=='/event' || request.method!=='POST')return text(404);
    const frame=await request.json();
    const socket=this.ctx.getWebSockets().find(s=>s.readyState===1);
    if(!socket || this.pending.size>=16)return text(503);
    const id=crypto.randomUUID();
    return new Promise(resolve=>{
      const done=(status,body='')=>{
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(text(status,body));
      };
      const timer=setTimeout(()=>done(503),5500);
      this.pending.set(id,{socket,done});
      try { socket.send(JSON.stringify({...frame,id})); }
      catch { done(503); }
    });
  }
  webSocketMessage(socket,message) {
    if(typeof message!=='string'||message.length>8192)return;
    try{
      const {id,status,body}=JSON.parse(message);
      const item=this.pending.get(id);
      if(!item || item.socket!==socket)return;
      if(status===200 && typeof body==='string' && body.length<=4096)item.done(200,body);
      else item.done([400,403,404,405,413,502,503].includes(status)?status:502);
    }catch{}
  }
  drop(socket) {
    for(const item of this.pending.values())if(item.socket===socket)item.done(503);
  }
  webSocketClose(socket) {this.drop(socket);}
  webSocketError(socket) {this.drop(socket);}
}
