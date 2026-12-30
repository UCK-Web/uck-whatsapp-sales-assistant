import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createReplySession} from '../reply.mjs';
import {PHONE_ID} from '../meta.mjs';
import {createApp} from '../server.mjs';

const config = {
  recipient:'15550100002',appSecret:'71'.repeat(16),token:'fixture-only-'+'ab'.repeat(20),mode:'chat'
};

function fixture(t, respond = async text => [text]) {
  const fixed = {
    url:'https://relay.example.workers.dev/webhook',key:'ab'.repeat(32),
    verifyToken:'11'.repeat(24),paused:false,verified:false,
    setPaused(value) { this.paused = value; },
    setVerified() { this.verified = true; }
  };
  const legacy = t.mock.fn(() => { throw Error('unexpected_quick_tunnel'); });
  const connections = [], sends = [];
  const start = async () => {
    const count = connections.length;
    const session = createReplySession({
      fixed, launch:legacy, createChat:()=>respond,
      relayConnect(options) {
        const bridge = {...options,close:t.mock.fn(()=>options.onState('stopped'))};
        connections.push(bridge);
        bridge.onState('connecting');
        bridge.onState('online');
        return bridge;
      },
      async transport(_, request) {
        sends.push(JSON.parse(request.body).text.body);
        return Response.json({messages:[{id:'wamid.fixture.'+sends.length}]});
      }
    });
    t.after(()=>session.stop());
    await session.start();
    assert.equal(legacy.mock.callCount(),0);
    assert.equal(connections.length,count+1);
    const bridge = connections.at(-1);
    const current = session.status();
    assert.equal(bridge.url,fixed.url);
    assert.equal(bridge.key,fixed.key);
    assert.ok(Number.isInteger(bridge.port) && bridge.port>0);
    assert.equal(bridge.port,session.port);
    assert.equal(current.expiresAt,0);
    assert.equal(current.connection,'online');
    assert.equal(current.url,fixed.url);
    assert.equal(current.verifyToken,fixed.verifyToken);
    assert.equal(current.configured,false);
    assert.ok(!JSON.stringify(current).includes(fixed.key));
    const endpoint = 'http://127.0.0.1:'+bridge.port+'/webhook';
    const verify = async (token,challenge='00743') => {
      const query = new URLSearchParams({
        'hub.mode':'subscribe','hub.verify_token':token,'hub.challenge':challenge
      });
      const r = await fetch(endpoint+'?'+query,{redirect:'error'});
      const body = await r.text();
      if (r.status===200) {
        assert.equal(body,challenge);
        bridge.onVerified();
      }
      return r.status;
    };
    const send = async (text, signed=true) => {
      const body = JSON.stringify({object:'whatsapp_business_account',entry:[{
        id:'2419841538763298',changes:[{field:'messages',value:{
          messaging_product:'whatsapp',metadata:{phone_number_id:PHONE_ID},
          messages:[{from:config.recipient,id:'wamid.'+text,type:'text',text:{body:text},
            timestamp:String(Math.floor(Date.now()/1000))}]
        }}]
      }]});
      const headers = {'Content-Type':'application/json'};
      if (signed) headers['X-Hub-Signature-256']='sha256='+createHmac('sha256',config.appSecret).update(body).digest('hex');
      const r = await fetch(endpoint,{method:'POST',headers,body,redirect:'error'});
      await r.text();
      return r.status;
    };
    return {session,bridge,verify,send};
  };
  return {fixed,start,sends};
}

test('pending setup stays local on server start and when the start button is pressed', async t => {
  const {fixed} = fixture(t);
  fixed.pending = true;
  const blocked = t.mock.fn(()=>{ throw Error('unexpected_external_call'); });
  const session = createReplySession({fixed,relayConnect:blocked,launch:blocked,transport:blocked});
  const server = createApp({fixed,replySession:session});
  t.after(()=>{server.closeAllConnections();server.close();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:'+server.address().port;
  function check(status) {
    assert.equal(status.state,'stopped');
    assert.equal(status.pending,true);
    assert.equal(status.fixed,true);
    assert.equal(status.connection,'stopped');
    assert.equal(status.url,'');
    assert.equal(status.verifyToken,'');
    assert.equal(session.port,undefined);
    assert.equal(blocked.mock.callCount(),0);
  }
  check(session.status());
  const response = await fetch(origin+'/local/reply/start',{
    method:'POST',redirect:'error',body:'{}',
    headers:{origin,'content-type':'application/json','x-uck-local':'1'}
  });
  assert.equal(response.status,200);
  check(await response.json());
  assert.deepEqual(await session.configure(config),{error:'offline'});
});

test('fixed callback verifies once, disarms on pause and reuses only the route after restart', async t => {
  const {fixed,start,sends} = fixture(t);
  const {session,bridge,verify} = await start();
  assert.equal(await verify('wrong'),403);
  assert.equal(await verify(fixed.verifyToken,'uck-probe-local'),200);
  assert.equal(session.status().verified,false);
  assert.equal(fixed.verified,false);
  assert.equal(await verify(fixed.verifyToken),200);
  assert.equal(session.status().verified,true);
  assert.equal(fixed.verified,true);
  const armed = await session.configure(config);
  assert.equal(armed.configured,true);
  assert.equal(armed.chat,true);
  session.stop('stopped',{pause:true});
  const stopped = session.status();
  assert.equal(stopped.state,'stopped');
  assert.equal(stopped.connection,'stopped');
  assert.equal(stopped.configured,false);
  assert.equal(stopped.chat,false);
  assert.equal(fixed.paused,true);
  assert.equal(bridge.close.mock.callCount(),1);
  bridge.onState('online');
  bridge.onVerified();
  assert.deepEqual(session.status(),stopped);
  const restarted = await start();
  assert.equal(fixed.paused,false);
  assert.equal(restarted.session.status().verified,true);
  assert.equal(restarted.session.status().url,armed.url);
  assert.equal(restarted.session.status().verifyToken,armed.verifyToken);
  assert.equal(await restarted.send('hello'),403);
  assert.deepEqual(sends,[]);
});

test('reconnecting preserves the armed session, in-flight turn, queue order and replay guard', async t => {
  const turns = [];
  const pending = Promise.withResolvers();
  t.after(()=>pending.resolve());
  const {fixed,start,sends} = fixture(t,async text=>{
    turns.push(text);
    if (text==='first') await pending.promise;
    return ['reply-'+text];
  });
  const {session,bridge,verify,send} = await start();
  assert.equal(await verify(fixed.verifyToken),200);
  assert.equal((await session.configure(config)).configured,true);
  assert.equal(await send('unsigned',false),403);
  assert.deepEqual(turns,[]);
  assert.equal(await send('first'),200);
  assert.equal(await send('second'),200);
  bridge.onState('reconnecting');
  assert.equal(session.status().connection,'reconnecting');
  assert.equal(session.status().configured,true);
  assert.equal(session.status().verified,true);
  bridge.onState('online');
  assert.equal(session.status().connection,'online');
  assert.equal(session.status().chat,true);
  assert.equal(session.status().url,fixed.url);
  assert.equal(session.status().expiresAt,0);
  assert.equal(await send('first'),200);
  assert.equal(await send('third'),200);
  assert.deepEqual(turns,['first']);
  assert.deepEqual(sends,[]);
  pending.resolve();
  for (let i=0; i<100 && session.status().replies<3; i++) await delay(10);
  assert.deepEqual(turns,['first','second','third']);
  assert.deepEqual(sends,['reply-first','reply-second','reply-third']);
  assert.equal(session.status().replies,3);
});
