import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createReplySession} from '../reply.mjs';
import {createPhoneChat} from '../phone-chat.mjs';
import {PHONE_ID} from '../meta.mjs';
import {SALES_AGENT_ID} from '../openai-client.mjs';

// Deliberately unsorted. Two distinct phones share the same display suffix.
const phones = ['15550100004','15550100001','15550110004','15550100002','15550100003'];
const other = '15550100006';
const appSecret = 'de'.repeat(16);
const token = 'fixture-token-' + 'f'.repeat(24);
const apiKey = 'offline-only';
const tools = ['list_categories','read_catalogue','get_products'];
const message = (from,text,id) => ({
  from,type:'text',id,timestamp:String(Math.floor(Date.now()/1000)),text:{body:text}
});
const receipt = (recipient_id,id,status,code) => ({
  recipient_id,id,status,...(code ? {errors:[{code}]} : {})
});

async function waitFor(condition,description) {
  const deadline = Date.now()+3500;
  while (!condition() && Date.now()<deadline) await delay(8);
  assert.ok(condition(),description);
}

// Only the isolated loopback listener is real. Production code handles signature checks,
// agent routing, tool argument mapping, chat histories and the outbound text envelope.
async function setup(t) {
  const blocked = Promise.withResolvers();
  const sends = [], turns = [], reads = [], forbidden = [], books = [];
  const session = createReplySession({
    launch:()=>{throw Error('Quick tunnels are disabled in this test');},
    async transport(_url,request) {
      const msg = JSON.parse(request.body);
      const id = 'out-'+sends.length;
      sends.push({to:msg.to,text:msg.text?.body,type:msg.type,id});
      if (msg.text?.body==='echo:send error') {
        return Response.json({error:{code:131030}},{status:400});
      }
      return Response.json({messages:[{id}]});
    },
    createFlow(options) {
      const owner = options.recipient;
      const index = phones.indexOf(owner);
      const itemCode = 'MODEL-'+index;
      const group = 'GROUP-'+index;
      const entry = {itemCode,unit:'UNIT',unitPrice:(100+index)+'.00'};
      function noSdk() {
        forbidden.push(owner);
        throw Error('Unexpected SDK operation');
      }
      return createPhoneChat(options,{
        apiKey,
        bookFactory(settings) {
          books.push({owner,settings});
          return {
            async listCategories() {
              reads.push({owner,method:'list'});
              return {categories:[{ItemGroup:group,itemCount:1}]};
            },
            async readCatalogue(args) {
              reads.push({owner,method:'catalogue',args});
              return {records:[entry],nextOffset:null};
            },
            async getProducts(args) {
              reads.push({owner,method:'products',args});
              return {records:[{...entry,location:'HQ',onHand:String(5+index)}]};
            },
            matchDebtor:noSdk,prepareOrder:noSdk,createInvoice:noSdk,exportPdf:noSdk,close(){}
          };
        },
        agentFactory() {
          return {
            async general({message,history}) {
              turns.push({owner,message,history});
              if (message==='wait for A') await blocked.promise;
              if (message==='agent error') throw Error('fixture failure');
              if (message==='bad route') return {tool:'route_to_specialist',arguments:{}};
              if (message==='目前有卖什么产品') return {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'overview'}};
              if (message==='prices and stock' || message.includes('开')) {
                return {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'sales'}};
              }
              return {text:'echo:'+message};
            },
            async sales({message,list_categories,read_catalogue,get_products}) {
              if (message==='目前有卖什么产品') throw Object.assign(Error('private detail'),{
                cause:{cause:{code:'SELF_SIGNED_CERT_IN_CHAIN'}}
              });
              const {categories:[{ItemGroup}]} = await list_categories({});
              const {records:[row]} = await read_catalogue({ItemGroup,offset:0});
              const {records:[product]} = await get_products({
                keys:[{ItemCode:row.itemCode,UOM:row.unit,Location:'HQ'}]
              });
              return {messages:[[ItemGroup,product.itemCode,product.unitPrice,product.onHand].join(' ')]};
            }
          };
        }
      });
    }
  });
  t.after(()=>{ session.stop(); blocked.resolve(); });
  await session.start({localOnly:true});
  const status = await session.configure({mode:'chat',recipients:phones,appSecret,token});
  assert.equal(status.configured,true);
  assert.equal(status.chat,true);
  assert.equal(status.invoice,false);
  assert.deepEqual(status.participants.map(p=>p.last4),phones.map(p=>p.slice(-4)));
  assert.equal(status.replies,0);
  async function post(fields) {
    const body = JSON.stringify({object:'whatsapp_business_account',entry:[{
      id:'2419841538763298',changes:[{field:'messages',value:{
        messaging_product:'whatsapp',metadata:{phone_number_id:PHONE_ID},...fields
      }}]
    }]});
    const signature = createHmac('sha256',appSecret).update(body).digest('hex');
    const response = await fetch('http://127.0.0.1:'+session.port+'/webhook',{
      method:'POST',body,redirect:'error',
      headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+signature}
    });
    assert.equal(response.status,200);
    await response.text();
  }
  const people = ()=>session.status().participants;
  return {session,people,post,sends,turns,reads,books,forbidden,release:blocked.resolve};
}

test('five recipients have independent queues, histories, destinations and inbound message IDs',async t=>{
  const {session,people,post,turns,sends,release} = await setup(t);
  const first = ['wait for A','B first','C first','D first','E first'];
  const next = ['A next','B next','C next','D next','E next'];
  await post({messages:[
    ...phones.map((phone,i)=>message(phone,first[i],'same-id')),
    message(phones[1],'duplicate B','same-id'),message(other,'not allowed','sixth')
  ]});
  await post({messages:[
    message(phones[0],'duplicate A','same-id'),
    ...phones.map((phone,i)=>message(phone,next[i],'second-id')),
    message(phones[2],'duplicate C','same-id')
  ]});
  await waitFor(()=>people().slice(1).every(p=>p.replies===2),'B–E should finish while A is waiting');
  assert.equal(session.status().replies,8);
  assert.equal(people()[0].replies,0);
  assert.deepEqual(turns.filter(x=>x.owner===phones[0]).map(x=>x.message),[first[0]]);
  assert.ok(!sends.some(x=>x.to===phones[0]));
  release();
  await waitFor(()=>people()[0].replies===2,'A should resume in order');
  assert.equal(session.status().replies,10);
  assert.equal(turns.length,10);
  assert.equal(sends.length,10);
  for (const [i,phone] of phones.entries()) {
    assert.deepEqual(turns.filter(x=>x.owner===phone),[
      {owner:phone,message:first[i],history:[]},
      {owner:phone,message:next[i],history:[
        {role:'user',text:first[i]},{role:'assistant',text:'echo:'+first[i]}
      ]}
    ]);
    assert.deepEqual(sends.filter(x=>x.to===phone).map(x=>x.text),['echo:'+first[i],'echo:'+next[i]]);
    assert.equal(people()[i].lastAgent,'General Agent');
  }
  const more = Array.from({length:16},(_,i)=>message(phones[1],'B '+i,'more-'+i));
  await post({messages:more});
  await waitFor(()=>people()[1].replies===18,'continued conversation must not end after three turns');
  assert.deepEqual(people().map(p=>p.replies),[2,18,2,2,2]);
  assert.equal(session.status().replies,26);
  assert.deepEqual(sends.slice(10).map(x=>[x.to,x.text]),more.map(m=>[phones[1],'echo:'+m.text.body]));
  for (const secret of [appSecret,token,apiKey,...phones,...first,...next]) {
    assert.ok(!JSON.stringify(session.status()).includes(secret));
  }
});

test('all five Sales Agent conversations use their own read-only book and never invoice',async t=>{
  const {session,people,post,sends,turns,reads,books,forbidden} = await setup(t);
  await post({messages:phones.map((phone,i)=>message(phone,'prices and stock','lookup-'+i))});
  await waitFor(()=>session.status().replies===5,'everyone should receive the product enquiry result');
  assert.equal(books.length,5);
  for (const [i,phone] of phones.entries()) {
    assert.deepEqual(books.find(b=>b.owner===phone)?.settings,{testReads:true,sdk:false,allowInvoice:false});
    assert.deepEqual(reads.filter(r=>r.owner===phone),[
      {owner:phone,method:'list'},
      {owner:phone,method:'catalogue',args:{category:'GROUP-'+i,offset:0}},
      {owner:phone,method:'products',args:{keys:[{itemCode:'MODEL-'+i,unit:'UNIT',location:'HQ'}]}}
    ]);
    assert.deepEqual(sends.filter(x=>x.to===phone).map(x=>x.text),
      ['GROUP-'+i+' MODEL-'+i+' '+(100+i)+'.00 '+(5+i)]);
    assert.equal(people()[i].lastAgent,'Sales Agent');
    assert.deepEqual(people()[i].lastTools,tools);
  }
  await post({messages:phones.flatMap((phone,i)=>[
    message(phone,'我要开单 1 个 MODEL-'+i+' UNIT HQ','order-'+i),
    message(phone,'确认开票','confirm-'+i)
  ])});
  await waitFor(()=>people().every(p=>p.replies===3),'read-only confirmation should produce a text reply');
  assert.equal(session.status().invoice,false);
  assert.deepEqual(forbidden,[]);
  assert.equal(turns.length,5,'orders and confirmations must be rejected locally without calling agents');
  assert.equal(reads.length,15,'orders and confirmations should not trigger extra catalogue lookups');
  assert.equal(sends.length,15);
  assert.ok(sends.every(s=>s.type==='text'));
  for (const phone of phones) {
    const replies = sends.filter(s=>s.to===phone);
    assert.equal(replies.length,3);
    for (const {text} of replies.slice(1)) assert.match(text,/查询.*未开单/);
  }
});

test('outbound errors and signed receipts affect only their matching phone and message',async t=>{
  const {people,post,sends} = await setup(t);
  const texts = ['A','B','C','send error','agent error'];
  await post({messages:phones.map((phone,i)=>message(phone,texts[i],'in-'+i))});
  await waitFor(()=>people().every(p=>['accepted','failed'].includes(p.state)),'expected terminal responses');
  assert.deepEqual(people().map(p=>p.state),['accepted','accepted','accepted','failed','failed']);
  assert.equal(people()[3].error,'provider');
  assert.equal(people()[3].code,131030);
  assert.equal(people()[4].error,'openai');
  const ids = phones.map(phone=>sends.find(x=>x.to===phone).id);
  const failures = structuredClone(people().slice(3));
  await post({statuses:[
    receipt(phones[0],ids[2],'failed',131031), // Correct ID but incorrect recipient, same last four digits.
    receipt(phones[1],ids[1],'failed',131026),
    receipt(phones[0],ids[0],'delivered')
  ]});
  await waitFor(()=>people()[0].state==='delivered' && people()[1].state==='failed','missing signed receipts');
  assert.equal(people()[1].error,'provider');
  assert.equal(people()[1].code,131026);
  assert.equal(people()[2].state,'accepted');
  assert.ok(!people()[2].error);
  assert.deepEqual(people().slice(3),failures);
  await post({messages:[message(phones[2],'C next','new-C')]});
  await waitFor(()=>people()[2].replies===2,'second C reply');
  await post({statuses:[receipt(phones[2],ids[2],'failed',999),receipt(phones[0],ids[0],'read')]});
  await waitFor(()=>people()[0].state==='read','missing read receipt');
  assert.equal(people()[2].state,'accepted');
  assert.deepEqual(people().slice(3),failures);
  await post({messages:[message(phones[3],'retry D','new-D'),message(phones[4],'retry E','new-E')]});
  await waitFor(()=>people().slice(3).every(p=>p.state==='accepted'),'failed recipients should recover');
  assert.deepEqual(people().map(p=>p.state),['read','failed','accepted','accepted','accepted']);
  assert.ok(people().slice(3).every(p=>!p.error && !p.code));
  assert.equal(people()[1].code,131026);
});

test('the failed stage and the receipt for a fallback are independent per phone and reset on recovery',async t=>{
  const {session,people,post,sends,turns}=await setup(t);
  await post({messages:[message(phones[0],'目前有卖什么产品','one')]});
  await waitFor(()=>people()[0].replies===1,'missing fallback');
  assert.equal(session.status().stage,'sales');
  assert.equal(session.status().reason,'tls');
  assert.equal(session.status().fallbackDelivery,'accepted');
  assert.doesNotMatch(sends[0].text,/OpenAI|TLS|额度|private/);
  assert.doesNotMatch(JSON.stringify(session.status()),/private|SELF_SIGNED|目前有卖什么产品/);
  await post({messages:[message(phones[1],'bad route','two'),message(phones[2],'agent error','three')]});
  await waitFor(()=>session.status().replies===3,'other phones should complete');
  assert.equal(people()[1].stage,'general');
  assert.equal(people()[1].reason,'route');
  assert.equal(people()[2].reason,'unknown');
  const id=i=>sends.find(s=>s.to===phones[i]).id;
  await post({statuses:[receipt(phones[0],id(0),'delivered'),receipt(phones[1],id(1),'failed',131030),
    receipt(phones[2],id(0),'read')]});
  await waitFor(()=>people()[0].fallbackDelivery==='delivered','missing receipt');
  assert.equal(people()[1].fallbackDelivery,'failed');
  assert.equal(people()[1].code,131030);
  assert.equal(people()[1].reason,'route');
  assert.equal(people()[2].fallbackDelivery,'accepted');
  await post({statuses:[receipt(phones[0],id(0),'read'),receipt(phones[0],id(0),'failed',131030)]});
  await waitFor(()=>people()[0].fallbackDelivery==='read','missing read receipt');
  assert.equal(people()[0].state,'failed');
  assert.equal(people()[0].error,'openai');
  assert.equal(people()[0].code,undefined);
  assert.equal(people()[0].reason,'tls');
  await post({messages:[message(phones[0],'prices and stock','four')]});
  await waitFor(()=>people()[0].replies===2,'delivery should recover');
  await post({statuses:[receipt(phones[0],id(0),'failed',999)]});
  assert.equal(people()[0].state,'accepted');
  assert.ok(!people()[0].reason && !people()[0].stage && !people()[0].fallbackDelivery);
  assert.deepEqual(turns.at(-1).history,[]);
  assert.equal(people()[1].reason,'route');
});
