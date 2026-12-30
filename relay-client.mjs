import {request} from 'node:http';

const limit = 256 * 1024;
const encodedLimit = Math.ceil(limit / 3) * 4;
const protocol = 'uck-v1';

// The relay selects neither a host nor a path. Only the isolated webhook listener
// is reachable. The listener validates the original signed bytes and phone number.
async function forward(port, frame, signal) {
  const {method, query, signature, body} = frame;
  const headers = {};
  let path = '/webhook', bytes;
  if (method === 'GET') {
    if (typeof query !== 'string' || !query.startsWith('?') || query.length > 4096 ||
        /[#\x00-\x20\x7f-\uffff]/.test(query)) return {status:400};
    path += query;
  } else if (method === 'POST') {
    if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return {status:403};
    if (typeof body !== 'string') return {status:400};
    if (body.length > encodedLimit) return {status:413};
    bytes = Buffer.from(body, 'base64');
    if (bytes.length > limit) return {status:413};
    if (!bytes.length || bytes.toString('base64') !== body) return {status:400};
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = bytes.length;
    headers['X-Hub-Signature-256'] = signature;
  } else return {status:405};

  // A single attempt, no redirects and no retries of message bodies after reconnect.
  return new Promise((resolve,reject) => {
    const req = request({hostname:'127.0.0.1',port,method,path,headers,agent:false,
      signal:AbortSignal.any([signal,AbortSignal.timeout(4000)])}, res => {
      const status = res.statusCode;
      const chunks = [];
      let size = 0;
      res.on('error',reject);
      res.on('data',chunk => {
        size += chunk.length;
        if (size > 4096) res.destroy(Error('invalid_local_reply'));
        else chunks.push(chunk);
      });
      res.on('end',() => {
        if (status === 200) resolve({status,body:Buffer.concat(chunks).toString('utf8')});
        else resolve({status:status >= 400 && status <= 599 ? status : 502});
      });
    });
    req.on('error',reject);
    req.end(bytes);
  });
}

export function connectRelay({url,key,port,onState=()=>{},onVerified=()=>{},
  WebSocketImpl=globalThis.WebSocket,random=Math.random}) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.port || target.username || target.password ||
      !/^(?:[a-z0-9-]{1,63}\.){2}workers\.dev$/.test(target.hostname) ||
      target.pathname !== '/webhook' || target.search || target.hash ||
      typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw Error('invalid_relay_config');

  let current, timer, stopped = false, failures = 0;
  function disconnect() {
    clearTimeout(timer);
    const previous = current;
    current = undefined;
    previous?.controller.abort();
    try { previous?.socket.close(); } catch {}
  }
  function close() {
    if (stopped) return;
    stopped = true;
    disconnect();
    onState('stopped');
  }
  function retry() {
    if (stopped) return;
    disconnect();
    const delay = Math.min(30_000,1000 * 2 ** Math.min(5,failures++));
    timer = setTimeout(connect,Math.round(delay * (0.75 + random() * 0.25)));
    onState('reconnecting');
  }
  function connect() {
    if (stopped) return;
    let socket;
    try {
      socket = new WebSocketImpl('wss://' + target.host + '/connect',[protocol,'auth.' + key]);
    } catch { retry(); return; }
    const session = current = {socket,controller:new AbortController()};
    const pending = new Set();
    const live = () => current === session;
    let waiting = false, online = false;
    function schedulePing() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!live()) return;
        waiting = true;
        timer = setTimeout(() => { if (live()) retry(); },15_000);
        try { socket.send('ping'); } catch { retry(); }
      },45_000);
    }
    timer = setTimeout(() => { if (live()) retry(); },15_000);
    socket.addEventListener('open',() => {
      if (!live()) return;
      if (socket.protocol !== protocol) return retry();
      online = true;
      schedulePing();
      onState('online');
    });
    socket.addEventListener('error',() => { if (live()) retry(); });
    socket.addEventListener('close',event => {
      if (!live()) return;
      if (event.code === 4001) close(); // A newer client owns this connection.
      else retry();
    });
    socket.addEventListener('message',async ({data}) => {
      if (!live() || !online || typeof data !== 'string') return;
      if (data === 'pong') {
        if (waiting) {
          waiting = false;
          failures = 0;
          schedulePing();
        }
        return;
      }
      if (data.length > encodedLimit + 4096) return;
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      const id = frame?.id;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(id) || pending.has(id)) return;
      let result = {status:503};
      if (pending.size < 16) {
        pending.add(id);
        try { result = await forward(port,frame,session.controller.signal); }
        catch { result = {status:502}; }
        finally { pending.delete(id); }
      }
      if (!live()) return;
      try { socket.send(JSON.stringify({id,status:result.status,body:result.body ?? ''})); }
      catch { retry(); return; }
      if (frame.method === 'GET' && result.status === 200) onVerified();
    });
  }
  onState('connecting');
  connect();
  return {close};
}
