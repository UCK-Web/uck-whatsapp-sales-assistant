import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { createReplySession } from '../reply.mjs';
import {createPhoneChat} from '../phone-chat.mjs';
import {SALES_AGENT_ID} from '../openai-client.mjs';

const recipient = '15550100002';
const phoneId = '1500570096480099';
const waba = '2419841538763298';
const outboundId = 'wamid.testreply';
const now = () => String(Math.floor(Date.now() / 1000));

function event({ account = waba, phone = phoneId, sender = recipient, text = 'Hello',
  id = 'wamid.' + randomBytes(6).toString('hex'), receipt } = {}) {
  const payload = receipt
    ? { statuses: [{ id: outboundId, recipient_id: recipient, timestamp: now(), status: 'delivered', ...receipt }] }
    : { messages: [{ id, from: sender, timestamp: now(), type: 'text', text: { body: text } }] };
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: account, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: phone }, ...payload,
    } }] }],
  };
}

async function untilState(session, expected) {
  const end = Date.now() + 2000;
  while (session.status().state !== expected && Date.now() < end) await pause(10);
  assert.equal(session.status().state, expected);
}

async function withLocalSession(run, {createChat, createFlow, outbound} = {}) {
  const appSecret = randomBytes(16).toString('hex');
  const token = 'fake' + randomBytes(25).toString('hex');
  const calls = [];
  const transport = async (url, request) => {
    calls.push({ url: String(url), method: request.method, body: JSON.parse(request.body) });
    if (outbound) return outbound(calls.length, request.signal);
    return Response.json({ messages: [{ id: outboundId }] });
  };
  const session = createReplySession({ transport, createChat, createFlow });
  try {
    const initial = await session.start({ localOnly: true });
    const base = 'http://127.0.0.1:' + session.port;
    const get = path => fetch(base + path, { redirect: 'error' });
    const verify = value => get('/webhook?' + new URLSearchParams({
      'hub.mode': 'subscribe', 'hub.verify_token': value, 'hub.challenge': '000731',
    }));
    const post = async (payload, key = appSecret) => {
      const body = JSON.stringify(payload);
      const signature = createHmac('sha256', key).update(body).digest('hex');
      const response = await fetch(base + '/webhook', {
        method: 'POST', body, redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + signature },
      });
      await response.text();
      return response.status;
    };
    const configure = async (mode,threeTurns=false) => {
      const result = await session.configure({ appSecret, token, recipient, mode, threeTurns });
      if (result.error) return result;
      const status = session.status();
      assert.equal(status.configured, true);
      assert.equal(status.last4, recipient.slice(-4));
      for (const secret of [appSecret, token]) assert.equal(JSON.stringify(status).includes(secret), false);
      return result;
    };
    await run({ initial, session, calls, get, verify, configure, post, appSecret, token });
  } finally {
    await session.stop();
  }
}

test('signed chat events reach the saved-agent adapter and the bound Meta transport once per turn', async () => {
  const calls=[];
  const responder=options=>createPhoneChat(options,{
    apiKey:'fixture-only',
    agentFactory:()=>({
      async general({message,history}){
        calls.push([message,history.length]);
        if(message==='Hello')return {text:'Test welcome'};
        return {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'stock'}};
      },
      async sales({get_products}){
        const data=await get_products({keys:[{ItemCode:'CODE',UOM:'UNIT',Location:'HQ'}]});
        return {messages:['Stock',data.records[0].onHand]};
      }
    }),
    bookFactory:opts=>{
      assert.equal(opts.allowInvoice,false);
      return {async getProducts({keys}){return {records:[{...keys[0],onHand:'17'}]};},close(){}};
    }
  });
  await withLocalSession(async ({configure,session,calls:outgoing,post})=>{
    assert.equal((await configure('chat')).chat,true);
    await post(event({text:'Hello'}));
    await untilState(session,'accepted');
    await post(event({text:'stock CODE'}));
    const end=Date.now()+2000;
    while(session.status().replies<2 && Date.now()<end) await pause(10);
    assert.deepEqual(calls,[['Hello',0],['stock CODE',2]]);
    assert.deepEqual(outgoing.map(c=>c.body.text.body),['Test welcome','Stock','17']);
    assert.equal(session.status().replies,2);
  },{createFlow:responder});
});

test('continuous phone mode keeps the conversation after the third turn and reads live categories on turn four', async () => {
  let reads = 0;
  const responder=options=>createPhoneChat(options,{
    apiKey:'offline-fixture',
    agentFactory:()=>({
      async general({message,history}) {
        if(message==='目前有卖什么产品' || message==='这类有什么') {
          const followup=message==='这类有什么';
          assert.equal(history.length,followup?8:6);
          if(followup)assert.equal(history.at(-1).text,'DESKTOP');
          return {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'browse'}};
        }
        return {text:'Hi'};
      },
      async sales({message,history,list_categories,read_catalogue}) {
        if(message==='这类有什么') {
          const page=await read_catalogue({ItemGroup:history.at(-1).text,offset:0});
          return {messages:[page.records[0].itemCode]};
        }
        const data=await list_categories({});
        return {messages:[data.categories.map(c=>c.ItemGroup).join(', ')]};
      }
    }),
    bookFactory:opts=>{
      assert.equal(opts.sdk,false);
      assert.equal(opts.allowInvoice,false);
      return {
        async listCategories(){reads++;return {categories:[{ItemGroup:'DESKTOP',itemCount:1}]};},
        async readCatalogue({category}){assert.equal(category,'DESKTOP');return {records:[{itemCode:'EXAMPLE'}],nextOffset:null};},
        close(){}
      };
    }
  });
  await withLocalSession(async ({configure,session,post,calls})=>{
    assert.equal((await configure('chat')).threeTurns,false);
    for (const text of ['Hello','Hi','你好','目前有卖什么产品']) await post(event({text}));
    const end=Date.now()+2000;
    while(session.status().replies<4 && Date.now()<end) await pause(10);
    const result=session.status();
    assert.equal(result.replies,4);
    assert.equal(result.chat,true);
    assert.equal(result.invoice,false);
    assert.equal(result.testEnded,false);
    assert.equal(result.lastAgent,'Sales Agent');
    assert.deepEqual(result.lastTools,['list_categories']);
    assert.equal(reads,1);
    assert.equal(calls.at(-1).body.text.body,'DESKTOP');
    assert.doesNotMatch(JSON.stringify(result),/DESKTOP|目前有卖什么产品/);
    await post(event({text:'这类有什么'}));
    const deadline=Date.now()+2000;
    while(session.status().replies<5 && Date.now()<deadline) await pause(10);
    assert.equal(session.status().replies,5);
    assert.equal(session.status().chat,true);
    assert.deepEqual(session.status().lastTools,['read_catalogue']);
    assert.equal(calls.at(-1).body.text.body,'EXAMPLE');
  },{createFlow:responder});
});

test('allow one to five distinct test phones and reject unsafe or obsolete settings atomically',async()=>{
  const phones=Array.from({length:5},(_,i)=>'1555010000'+(i+2));
  const options={mode:'chat',token:'fixture'+randomBytes(20).toString('hex'),appSecret:randomBytes(16).toString('hex')};
  await withLocalSession(async({session})=>{
    const apply=(input)=>session.configure({...options,...input});
    for(let n=1;n<=5;n++){
      const result=await apply({recipients:phones.slice(0,n)});
      assert.equal(result.chat,true);
      assert.deepEqual(result.participants.map(p=>p.last4),phones.slice(0,n).map(v=>v.slice(-4)));
      assert.equal(result.invoice,false);
    }
    const before=session.status();
    for(const recipients of [[],[...phones,'15550100007'],[phones[0],'+1 (555) 010-0002'],
      ['+1 555 667 8471'],[''],[null],['0123456789'],[{}],phones[0],null]){
      assert.deepEqual(await apply({recipients}),{error:'recipients'});
    }
    for(const [params,error] of [
      [{mode:'invoice',acUser:'TEST',enableInvoice:true},'invoice_disabled'],
      [{enableInvoice:true},'invoice_disabled'],[{mode:'alternate'},'mode'],[{threeTurns:true},'mode'],
      [{mode:'hello'},'recipients'],[{recipient:phones[0]},'recipients'],[{token:''},'input']
    ]) assert.deepEqual(await apply({recipients:phones,...params}),{error});
    assert.deepEqual(session.status(),before);
    const snapshot=JSON.stringify(before);
    for(const secret of [...phones,options.appSecret,options.token]) assert.ok(!snapshot.includes(secret));
  },{createChat:()=>async()=>['safe']});
});

test('partial setup failure rolls back all new readers and old queued sends cannot escape a replacement',async()=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  const closed=[],handled=[],signals=[];
  const make=async({recipient:phone,signal,transport,data})=>{
    assert.deepEqual(data,{mode:'chat'});
    if(phone==='15550100009')throw Error('private failure');
    signals.push(signal);
    return {
      close(){closed.push(phone);},
      async turn({message}){
        handled.push(message);
        if(message==='blocked'){started.resolve();await gate.promise;}
        await transport('https://test.invalid',{body:JSON.stringify({to:phone,type:'text',text:{body:message}})});
        return {textAccepted:true,textIds:['sent']};
      }
    };
  };
  await withLocalSession(async({session,calls,post,appSecret,token})=>{
    const configure=recipients=>session.configure({mode:'chat',recipients,appSecret,token});
    const other='15550100003';
    const roster=await configure([recipient,other]);
    assert.deepEqual(await configure(['15550100004','15550100009']),{error:'chat'});
    assert.deepEqual(closed,['15550100004']);
    assert.deepEqual(session.status(),roster);
    assert.equal(signals[2].aborted,true);
    assert.equal(signals[0].aborted,false);
    await post(event({text:'blocked'}));
    await started.promise;
    await post(event({text:'queued'}));
    const changed=await configure([other]);
    assert.equal(changed.participants.length,1);
    assert.equal(signals[0].aborted,true);
    assert.equal(signals[1].aborted,true);
    assert.deepEqual(closed,['15550100004',recipient,other]);
    gate.resolve();
    await post(event({text:'old number'}));
    await post(event({sender:other,text:'new number'}));
    await untilState(session,'accepted');
    assert.deepEqual(handled,['blocked','new number']);
    assert.deepEqual(calls.map(c=>c.body.to),[other]);
    assert.equal(session.status().replies,1);
  },{createFlow:make});
});

test('public listener exposes only the webhook and verifies the subscription challenge', async () => {
  await withLocalSession(async ({ initial, session, calls, get, verify, configure }) => {
    assert.ok(initial.verifyToken);
    assert.equal(initial.configured, false);
    assert.equal(initial.verified, false);
    for (const path of ['/', '/local/reply', '/local/status', '/local/reply/configure']) {
      const response = await get(path);
      assert.equal(response.status, 404, path);
      await response.text();
    }
    await configure();
    const invalid = await verify('wrong');
    assert.ok(invalid.status >= 400 && invalid.status < 500);
    await invalid.text();
    assert.equal(session.status().verified, false);
    const valid = await verify(initial.verifyToken);
    assert.equal(valid.status, 200);
    assert.equal(await valid.text(), '000731');
    assert.equal(session.status().verified, true);
    assert.equal(calls.length, 0);
  });
});

test('only an authenticated Hello matching the account, number and sender earns one reply', async () => {
  await withLocalSession(async ({ initial, session, calls, verify, configure, post }) => {
    await configure();
    const verification = await verify(initial.verifyToken);
    assert.equal(verification.status, 200);
    await verification.text();

    assert.equal(await post(event(), 'wrong'), 403);
    for (const ignored of [
      { account: '999999' }, { phone: '999999' }, { sender: '15550100003' },
      { text: 'What is the price?' }, { receipt: { id: 'wamid.unrelated' } },
    ]) {
      assert.equal(await post(event(ignored)), 200);
    }
    await pause(30);
    assert.equal(calls.length, 0);

    assert.deepEqual(await Promise.all([post(event()), post(event())]), [200, 200]);
    await untilState(session, 'accepted');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/' + phoneId + '/messages'));
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].body.to, recipient);
    assert.equal(calls[0].body.type, 'text');
    assert.ok(calls[0].body.text.body.trim());

    for (const receipt of [{ id: 'wamid.other' }, { recipient_id: '15550100003' }]) {
      assert.equal(await post(event({ receipt })), 200);
      assert.equal(session.status().state, 'accepted');
    }
    assert.equal(await post(event({ receipt: {} })), 200);
    await untilState(session, 'delivered');
    assert.equal(await post(event()), 200);
    await pause(30);
    assert.equal(calls.length, 1);
  });
});

test('chat mode requires an explicit responder and never falls back to Hello', async () => {
  await withLocalSession(async ({ configure, session, calls, post }) => {
    assert.deepEqual(await configure('chat'), {error:'chat'});
    assert.equal(session.status().chat, false);
    assert.equal(await post(event()), 403);
    assert.equal(calls.length, 0);
  });
});

test('chat mode validates each event, preserves turn and text order, and stays active after delivery', {timeout:5000}, async () => {
  const received = [];
  const gate = Promise.withResolvers();
  const createChat = () => async text => {
    received.push(text);
    if (received.length === 1) {
      await gate.promise;
      return ['第一条', '第二条'];
    }
    return ['Got it'];
  };
  await withLocalSession(async ({ configure, session, calls, post }) => {
    const ready = await configure('chat');
    assert.equal(ready.chat, true);
    assert.equal(ready.replies, 0);
    assert.equal(await post(event(), 'wrong'), 403);
    const stale = event();
    stale.entry[0].changes[0].value.messages[0].timestamp = '1000000000';
    for (const ignored of [
      stale, event({ account:'0' }), event({ phone:'0' }), event({ sender:'15550100003' }),
      event({ text:'  ' }), event({ text:'x'.repeat(4097) }), event({ id:' ' }), event({ receipt:{} })
    ]) assert.equal(await post(ignored), 200);
    const first = event({ text:'查询库存' });
    assert.equal(await post(first), 200);
    assert.equal(await post(first), 200);
    assert.equal(await post(event({ text:'And the price?' })), 200);
    assert.deepEqual(received, ['查询库存']);
    assert.equal(session.status().state, 'received');
    assert.equal(calls.length, 0);
    gate.resolve();
    await untilState(session, 'accepted');
    assert.deepEqual(received, ['查询库存','And the price?']);
    assert.deepEqual(calls.map(c=>c.body.text.body), ['第一条','第二条','Got it']);
    assert.ok(calls.every(c=>c.body.to===recipient && c.body.type==='text'));
    assert.equal(session.status().replies, 2);
    await post(event({ receipt:{id:'wamid.1'} }));
    assert.equal(session.status().state, 'accepted');
    await post(event({ receipt:{id:'wamid.3'} }));
    assert.equal(session.status().state, 'delivered');
    await post(event({ text:'Thanks' }));
    await untilState(session, 'accepted');
    assert.equal(session.status().replies, 3);
    assert.equal(session.status().chat, true);
    assert.equal(JSON.stringify(session.status()).includes('查询库存'), false);
  }, { createChat, outbound: n=>Response.json({messages:[{id:'wamid.'+n}]}) });
});

test('chat errors are sanitized and the next message can succeed', async () => {
  const createChat = () => async text => {
    if (text === 'fail') throw Error('private exception');
    return ['answer'];
  };
  await withLocalSession(async ({ configure, session, post }) => {
    await configure('chat');
    await post(event({text:'fail'}));
    await untilState(session, 'failed');
    assert.equal(session.status().error, 'chat');
    assert.equal(JSON.stringify(session.status()).includes('private'), false);
    await post(event({text:'retry later'}));
    await untilState(session, 'failed');
    assert.equal(session.status().code, 190);
    assert.equal(session.status().replies, 0);
    await post(event({text:'next'}));
    await untilState(session, 'accepted');
    assert.equal(session.status().code, undefined);
    assert.equal(session.status().replies, 1);
  }, { createChat, outbound: n=>n===1 ?
    Response.json({error:{code:190,message:'private'}},{status:400}) :
    Response.json({messages:[{id:'wamid.next'}]}) });
});

test('reconfiguration invalidates the old chat, its queued messages and its history', async () => {
  const gate = Promise.withResolvers();
  const inputs = [];
  let version = 0;
  const createChat = () => {
    const current = ++version;
    return async text => {
      inputs.push(text);
      if (current === 1) await gate.promise;
      return ['session '+current];
    };
  };
  await withLocalSession(async ({ configure, session, calls, post }) => {
    await configure('chat');
    await post(event({text:'old'}));
    await post(event({text:'queued'}));
    await untilState(session, 'received');
    assert.equal((await configure('chat')).state, 'ready');
    gate.resolve();
    await post(event({text:'new'}));
    await untilState(session, 'accepted');
    assert.deepEqual(inputs, ['old','new']);
    assert.deepEqual(calls.map(c=>c.body.text.body), ['session 2']);
    assert.equal(session.status().replies, 1);
    const reset = await configure();
    assert.equal(reset.chat, false);
    assert.equal(reset.replies, 0);
    await post(event({text:'nothing'}));
    assert.equal(calls.length, 1);
  }, { createChat });
});

test('stopping during a two-text turn cancels the remaining send and clears chat status', {timeout:5000}, async () => {
  const sent = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const outbound = async (n, signal) => {
    sent.resolve(signal);
    await gate.promise;
    return Response.json({messages:[{id:'wamid.'+n}]});
  };
  await withLocalSession(async ({ configure, session, calls, post }) => {
    await configure('chat');
    await post(event({text:'send two'}));
    const signal = await sent.promise;
    session.stop();
    assert.equal(signal.aborted, true);
    gate.resolve();
    await pause(10);
    assert.equal(calls.length, 1);
    assert.equal(session.status().state, 'stopped');
    assert.equal(session.status().chat, false);
    assert.equal(session.status().replies, 0);
    assert.equal(session.status().last4, '');
  }, { createChat:()=>async()=>['one','two'], outbound });
});
