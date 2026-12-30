import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {workerMetadata} from '../fixed-config.mjs';
import worker,{WebhookRelay} from '../cloudflare/relay.mjs';
import {checkRelay} from '../relay-check.mjs';

function edge(t) {
  const p={url:'https://example.local.workers.dev/webhook',
    key:randomBytes(32).toString('hex'),verifyToken:randomBytes(32).toString('hex')};
  const meta=workerMetadata(p);
  assert.ok(!JSON.stringify(meta).includes(p.key) && !JSON.stringify(meta).includes(p.verifyToken));
  const env=Object.fromEntries(meta.bindings.map(b=>[b.name,b.text]));
  const stub=t.mock.fn(async()=>new Response(null,{status:204}));
  env.RELAY={idFromName:name=>name,get:()=>({fetch:stub})};
  const route=(path,opt)=>worker.fetch(new Request(new URL(path,p.url),opt),env);
  return {p,env,stub,route};
}
test('Worker admits only the exact host, verification parameters and authorized PC handshake',async t=>{
  const {p,stub,route}=edge(t);
  const query='/webhook?hub.mode=subscribe&hub.challenge=17&hub.verify_token='+p.verifyToken;
  const upgrade=k=>({headers:{Upgrade:'websocket','Sec-WebSocket-Protocol':'uck-v1, auth.'+k}});
  for(const [path,opt,code] of [
    ['/local/reply',{},404],['/webhook',{method:'PUT'},405],
    ['https://other.local.workers.dev'+query,{},404],
    [query+'&hub.mode=subscribe',{},403],['/webhook',{},403],
    ['/connect',{},404],['/connect?x=1',upgrade(p.key),404],
    ['/connect',upgrade(p.verifyToken),403],
    ['/webhook',{method:'POST',body:'data'},403],
    ['/webhook',{method:'POST',body:new Uint8Array(262145),
      headers:{'x-hub-signature-256':'sha256='+'a'.repeat(64)}},413]
  ])assert.equal((await route(path,opt)).status,code);
  assert.equal(stub.mock.callCount(),0);
  assert.equal((await route('/connect',upgrade(p.key))).status,204);
  assert.equal(stub.mock.calls[0].arguments[1].headers['Sec-WebSocket-Protocol'],'uck-v1');
  assert.ok(!JSON.stringify(stub.mock.calls[0].arguments).includes(p.key));
  assert.equal((await route(query)).status,204);
});

test('an offline or disconnected local client never acknowledges a request it did not process',async()=>{
  const request=()=>new Request('https://internal/event',{method:'POST',body:'{"method":"GET"}'});
  const sockets=[];
  const obj=new WebhookRelay({getWebSockets:()=>sockets});
  assert.equal((await obj.fetch(request())).status,503);
  const sent=Promise.withResolvers();
  sockets.push({readyState:1,send:frame=>sent.resolve(JSON.parse(frame))});
  const pending=obj.fetch(request());
  const {id}=await sent.promise;
  obj.webSocketMessage({},JSON.stringify({id,status:200,body:'wrong socket'}));
  obj.webSocketClose(sockets[0]);
  assert.equal((await pending).status,503);
  assert.equal(obj.pending.size,0);
});

test('in-memory Worker and PC run signed HTTP on loopback with a real reconnect timer', {timeout:10000},async t=>{
  t.mock.method(globalThis,'fetch',()=>{throw Error('external fetch is forbidden');});
  t.mock.method(globalThis,'WebSocket',()=>{throw Error('external websocket is forbidden');});
  const r=await checkRelay();
  assert.ok(r.pass && r.localOnly && r.elapsed>=650);
  assert.equal(r.replies,1);
  assert.equal(globalThis.fetch.mock.callCount(),0);
  assert.equal(globalThis.WebSocket.mock.callCount(),0);
});
