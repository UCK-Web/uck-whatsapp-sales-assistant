import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../server.mjs';
import { createReplySession } from '../reply.mjs';
import { request } from 'node:http';
const server = createApp();
let base;
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());

function post(obj, origin = base, path = '/local/run') {
  return fetch(base + path, { method: 'POST', redirect: 'error',
    headers: {Origin:origin,'Content-Type':'application/json','X-UCK-Local':'1'},
    body:JSON.stringify(obj) });
}
test('simulator sends text via the local signature-checking receiver', async () => {
  const text = '  你好！Hello 👋\n下一行  ';
  const { status, pass, response } = await (await post({ kind:'text',text })).json();
  assert.equal(status,200);
  assert.equal(pass,true);
  assert.deepEqual(response,{ texts:[text],statuses:[] });
});
test('three self-checks report the expected statuses without exposing keys', async () => {
  for (const kind of ['verify','receipt','invalid']) {
    const result = await (await post({kind})).json();
    assert.equal(result.status, kind === 'invalid'?403:200);
    assert.equal(result.pass,true);
    assert.doesNotMatch(JSON.stringify(result), /verify_token|appSecret|sha256=/);
    if (kind === 'receipt') assert.deepEqual(result.response.texts,[]);
  }
});
test('forbid cross-site test/stop requests, and restrict paths and host', async () => {
  const foreign = 'https://invalid.example';
  for (const path of ['/local/run','/local/stop']) assert.equal((await post({kind:'verify'},foreign,path)).status,403);
  assert.equal((await fetch(base+'/server.mjs')).status,404);
  assert.equal((await fetch(base+'/local/status')).status,200);
  const status = await new Promise((resolve,reject) => {
    const r = request(base + '/', {headers:{Host:'other.invalid'}}, res => {
      res.resume();
      resolve(res.statusCode);
    });
    r.on('error',reject);
    r.end();
  });
  assert.equal(status,403);
});
test('reject empty, oversized and unsupported inputs', async () => {
  for (const input of [{kind:'text',text:' '},{kind:'text',text:'a'.repeat(1001)},{kind:'unknown'}]) {
    assert.equal((await post(input)).status,400);
  }
  assert.equal((await post({kind:'text',text:'a'.repeat(18000)})).status,413);
});

test('management page and API agree on five phones, refuse stale invoice and pilot settings',async t=>{
  const session=createReplySession({
    createChat:()=>async()=>['fixture'],keyReady:()=>true,
    transport:async()=>{throw Error('unexpected send');}
  });
  await session.start({localOnly:true});
  const app=createApp({replySession:session});
  app.listen(0,'127.0.0.1');
  await once(app,'listening');
  const origin='http://127.0.0.1:'+app.address().port;
  t.after(()=>{session.stop();app.closeAllConnections();app.close();});
  const form=await (await fetch(origin+'/reply')).text();
  assert.equal(form.match(/type="tel"/g)?.length,5);
  assert.doesNotMatch(form,/value="(?:invoice|pilot)"|id="acPassword"/);
  const recipients=Array.from({length:5},(_,i)=>'1555010000'+(i+2));
  const config={mode:'chat',recipients,appSecret:'ac'.repeat(16),token:'fixture-only-'.repeat(4)};
  const apply=async extra=>{
    const res=await fetch(origin+'/local/reply/configure',{
      method:'POST',headers:{origin,'X-UCK-Local':'1','Content-Type':'application/json'},
      body:JSON.stringify({...config,...extra})});
    return res.json();
  };
  const armed=await apply({});
  assert.equal(armed.chat,true);
  assert.deepEqual(armed.participants.map(p=>p.last4),recipients.map(v=>v.slice(-4)));
  assert.deepEqual(await apply({mode:'invoice',enableInvoice:true}),{error:'invoice_disabled'});
  assert.deepEqual(await apply({threeTurns:true}),{error:'mode'});
  const current=await (await fetch(origin+'/local/reply')).json();
  assert.equal(current.invoice,false);
  assert.deepEqual(current.participants,armed.participants);
  for(const value of [config.appSecret,config.token,...recipients]) assert.ok(!JSON.stringify(current).includes(value));
});
