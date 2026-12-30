import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createHmac} from 'node:crypto';
import {connectRelay} from '../relay-client.mjs';
import {verifyChallenge,verifySignature} from '../webhook.mjs';

const url = 'https://relay.example.workers.dev/webhook';
const key = '11'.repeat(32);
function fixture(t,port=12345) {
  const sockets = [], states = [], verified = [];
  class Socket extends EventTarget {
    sent = [];
    constructor(address,protocols) {
      super();
      Object.assign(this,{address,protocols});
      sockets.push(this);
    }
    open(protocol='uck-v1') { this.protocol = protocol; this.dispatchEvent(new Event('open')); }
    close(code=1000) { this.dispatchEvent(new CloseEvent('close',{code})); }
    send(data) { this.sent.push(data); this.dispatchEvent(new Event('sent')); }
    receive(data) { this.dispatchEvent(new MessageEvent('message',{data})); }
    async deliver(frame) {
      const done = once(this,'sent');
      this.receive(JSON.stringify(frame));
      await done;
      return JSON.parse(this.sent.at(-1));
    }
  }
  const relay = connectRelay({url,key,port,WebSocketImpl:Socket,random:()=>0,
    onState:value=>states.push(value),onVerified:()=>verified.push(true)});
  t.after(()=>relay.close());
  return {relay,sockets,states,verified};
}

test('only the fixed TLS worker origin can receive relay credentials',() => {
  const opts = {url,key,port:12345};
  for (const bad of [{url:'http://relay.example.workers.dev/webhook'},
    {url:url.replace('workers.dev','workers.dev.invalid')},{url:url+'?redirect=x'},
    {url:url.replace('/webhook','/local/status')},{key:'bad'},{port:0}]) {
    assert.throws(()=>connectRelay({...opts,...bad}),/invalid_relay_config/);
  }
});

test('reconnects automatically after disconnect and missed pong without replay', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {relay,sockets,states} = fixture(t);
  const tick = ms=>t.mock.timers.tick(ms);
  const first = sockets[0];
  assert.equal(first.address,'wss://relay.example.workers.dev/connect');
  assert.deepEqual(first.protocols,['uck-v1','auth.'+key]);
  first.open();
  first.close(1006);
  tick(749);
  assert.equal(sockets.length,1);
  tick(1);
  const second = sockets[1];
  second.open();
  assert.deepEqual(states,['connecting','online','reconnecting','online']);
  first.close(4001); // A delayed event from an old connection must not stop the new one.
  tick(45000);
  assert.deepEqual(second.sent,['ping']);
  second.receive('pong');
  tick(45000);
  assert.deepEqual(second.sent,['ping','ping']);
  tick(15000);
  assert.equal(states.at(-1),'reconnecting');
  tick(750);
  const third = sockets[2];
  third.open();
  assert.deepEqual(third.sent,[]);
  third.close(1006);
  relay.close();
  tick(60_000);
  assert.equal(sockets.length,3);
  assert.equal(states.at(-1),'stopped');
});

test('a stuck handshake, server selecting the wrong protocol, and a superseding connection', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {sockets,states} = fixture(t);
  const tick = ms=>t.mock.timers.tick(ms);
  tick(15000);
  tick(750);
  sockets[1].open('unexpected');
  assert.ok(!states.includes('online'));
  tick(1500);
  sockets[2].open();
  sockets[2].close(4001);
  tick(60000);
  assert.equal(sockets.length,3);
  assert.deepEqual(states,['connecting','reconnecting','reconnecting','online','stopped']);
});

test('closing aborts in-flight local requests and suppresses stale events', {timeout:3000}, async t => {
  let count = 0;
  const server = createServer(() => count++);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const {relay,sockets:[socket],verified} = fixture(t,server.address().port);
  const arrived = once(server,'request');
  socket.open();
  const event = JSON.stringify({id:'id-1',method:'GET',query:'?pending'});
  socket.receive(event);
  socket.receive(event);
  const [,res] = await arrived;
  const closed = once(res,'close');
  relay.close();
  socket.receive(event);
  await closed;
  assert.equal(count,1);
  assert.deepEqual(socket.sent,[]);
  assert.deepEqual(verified,[]);
});

test('only forwards local GET verification and signed raw POST at /webhook', {timeout:6000}, async t => {
  const seen = [];
  const server = createServer(async (req,res) => {
    seen.push(req.url);
    if (req.url === '/webhook?redirect') {
      res.writeHead(302,{Location:'/local/status'}).end();
      return;
    }
    if (req.method === 'GET') {
      const challenge = verifyChallenge(new URL(req.url,'http://localhost').searchParams,'local');
      res.writeHead(challenge ? 200 : 403).end(challenge ?? 'forbidden');
      return;
    }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const ok = verifySignature(Buffer.concat(parts),req.headers['x-hub-signature-256'],'secret');
    res.writeHead(ok ? 200 : 403).end(ok ? 'OK' : 'forbidden');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const {sockets:[socket],verified} = fixture(t,server.address().port);
  socket.open();
  const query = '?hub.mode=subscribe&hub.verify_token=local&hub.challenge=000731';
  const get = {id:'ab-1',method:'GET',query};
  assert.deepEqual(await socket.deliver(get),{id:get.id,status:200,body:'000731'});
  assert.equal((await socket.deliver({...get,query:query+'&hub.mode=subscribe'})).status,403);
  assert.equal((await socket.deliver({...get,query:'?redirect'})).status,502);
  assert.equal(verified.length,1);
  const raw = Buffer.from('{ "text": "你好" }\n');
  const post = {id:'ab-2',method:'POST',body:raw.toString('base64'),
    signature:'sha256='+createHmac('sha256','secret').update(raw).digest('hex')};
  assert.deepEqual(await socket.deliver({...post,path:'/local/stop'}),{id:post.id,status:200,body:'OK'});
  assert.equal((await socket.deliver({...post,body:'YQ=='})).status,403);
  for (const [frame,status] of [
    [{...get,method:'DELETE'},405],[{...get,query:'/../../local/stop'},400],
    [{...post,signature:'bad'},403],[{...post,body:'==='},400],
    [{...post,body:Buffer.alloc(256*1024+1).toString('base64')},413]
  ]) assert.equal((await socket.deliver(frame)).status,status);
  assert.deepEqual(seen,['/webhook'+query,'/webhook'+query+'&hub.mode=subscribe',
    '/webhook?redirect','/webhook','/webhook']);
  assert.equal(verified.length,1);
});
