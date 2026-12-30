import test from 'node:test';
import assert from 'node:assert/strict';
import {createConversation} from '../conversation.mjs';
import {salesIntent,salesReaders,functions} from '../tool-contracts.mjs';
import {orderMapping} from '../order-mapping.mjs';
import {SALES_AGENT_ID} from '../openai-client.mjs';
import {localHarness} from '../local-check.mjs';
import {createRev09Backend} from '../rev09.mjs';

test('The backend has no implicit combination of test book and external services',()=>{
  assert.throws(()=>createRev09Backend({}),/Explicit readers/);
  assert.throws(()=>createRev09Backend({agents:{},book:{}}),/messaging transport/);
  assert.throws(()=>createRev09Backend({book:{},transport(){}}),/agent client/);
});

const phone='15550100002';
const one={itemCode:'ASUS-T009',unit:'UNIT',location:'HQ',onHand:'20',available:null,unitPrice:'2699.00'};
const two={itemCode:'DELL-T005',unit:'UNIT',location:'HQ',onHand:'3',available:null,unitPrice:'3099.00'};
const args={keys:[{ItemCode:one.itemCode,UOM:one.unit,Location:one.location}]};
const book={
  readCatalogue:async()=>({records:[one,two],nextOffset:null}),
  getProducts:async()=>({records:[one]})
};
const request={tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'sales'}};
const purchase='Order 2 ASUS-T009 UNIT HQ';
const data={docKey:'87226169562434021',docNo:'TEST-IV-42',currency:'MYR',netAmount:'230.10',taxAmount:'2.20',totalAmount:'232.30'};

function fixture(options={}) {
  const saved=[],delivered=[],turns=[];
  const channel={
    async texts(messages) {delivered.push(messages);return {accepted:!options.reject,ids:messages.map((_,i)=>'id'+i)};},
    async pdf(){return {accepted:true,id:'msg',mediaId:'file'};},
    ...options.channel
  };
  const agents={
    async general(ctx) {turns.push(ctx); return ctx.message==='hi'?{text:'Hello'}:request;},
    async sales(ctx) {
      if(ctx.history.at(-1)?.invoice) return {messages:[ctx.history.at(-1).verifiedReply]};
      await ctx.get_products(args);
      return {messages:['Thanks']};
    },...options.agents
  };
  const accounting={
    async prepareOrder({lines}){return {debtorCode:'D',currency:'MYR',documentDate:'2026-12-29',
      lines:lines.map(line=>({...line,unitPrice:'115.05',discount:'',taxCode:'T'}))};},
    async matchDebtor(){return 'D';},
    async createInvoice(order){saved.push(order); return {...data};},
    async exportPdf(ref){assert.deepEqual(ref,{docKey:data.docKey,docNo:data.docNo,debtorCode:'D'});return Buffer.from('%PDF-');},
    ...options.accounting
  };
  const handle=createConversation({recipient:phone,agents,book,accounting,channel,prepareOrder:orderMapping(accounting)});
  return {say:(message,number=phone)=>handle({phone:number,message}),saved,delivered,turns};
}

test('Only Sales is allowed, and route parameters cannot carry an extra operation',()=>{
  assert.deepEqual(functions.route_to_specialist.parameters.properties.agent_id.enum,[SALES_AGENT_ID]);
  assert.equal(salesIntent(request),'sales');
  for(const invalid of [{agent_id:'different'},{intent:'  '},{invoice:true}])
    assert.throws(()=>salesIntent({...request,arguments:{...request.arguments,...invalid}}));
});
test('Readers require exact keys, disallow unknown fields and reject an unrelated stock record',async()=>{
  const read=salesReaders(book);
  for(const keys of [[],[{}],[{...args.keys[0],Price:1}]])
    await assert.rejects(read.get_products({keys}));
  await assert.rejects(read.get_products({keys:[{...args.keys[0],Location:'OTHER'}]}));
  await assert.rejects(read.read_catalogue({ItemGroup:'LAPTOP',offset:-1}));
  await assert.rejects(read.read_catalogue({ItemGroup:'LAPTOP',offset:0,query:'extra'}));
  const data=await read.get_products(args);
  assert.equal(data.records[0].available,null);
});
test('Category paging retains the supplied offset and does not guess subsequent pages',async()=>{
  const r=salesReaders({readCatalogue:async input=>{
    assert.deepEqual(input,{category:'C',offset:50});return {records:[one],nextOffset:100};
  }});
  assert.equal((await r.read_catalogue({ItemGroup:'C',offset:50})).nextOffset,100);
});
test('list_categories accepts only an empty object and reports verified groups, including an empty result',async()=>{
  assert.deepEqual(functions.list_categories.parameters,
    {type:'object',properties:{},required:[],additionalProperties:false});
  const calls=[],seen=[];
  let data={categories:[{ItemGroup:'DESKTOP',itemCount:3},{ItemGroup:'LAPTOP',itemCount:1}]};
  const readers=salesReaders({
    async listCategories(...args) {calls.push(args);return data;}
  },(name,result)=>seen.push([name,result]));
  for(const input of [undefined,null,[],false,'',0,{offset:0},{ItemGroup:'DESKTOP'},{invoice:true}])
    await assert.rejects(readers.list_categories(input));
  assert.deepEqual(calls,[]);
  for(const result of [data,{categories:[]}]) {
    data=result;
    assert.deepEqual(await readers.list_categories({}),result);
    assert.deepEqual(seen.at(-1),['list_categories',result]);
  }
  assert.deepEqual(calls,[[],[]]);
  assert.equal(seen.length,2);
});
test('Invalid category rows and duplicate groups cannot reach the Sales Agent',async()=>{
  const valid={ItemGroup:'DESKTOP',itemCount:1};
  const invalid=[null,{}, {categories:'DESKTOP'}, {categories:[null]}, {categories:[valid,{...valid}]},
    {categories:[valid,{...valid,ItemGroup:' desktop '} ]},
    {categories:[valid],extra:1}, {categories:[{...valid,stock:99}]},
    ...['','  ',null,1].map(ItemGroup=>({categories:[{...valid,ItemGroup}]})),
    ...[0,-1,1.5,'5',null,NaN,Infinity,Number.MAX_SAFE_INTEGER+1].map(itemCount=>({categories:[{...valid,itemCount}]}))];
  const seen=[];
  for(const data of invalid) {
    const readers=salesReaders({listCategories:async()=>data},(...event)=>seen.push(event));
    await assert.rejects(readers.list_categories({}));
  }
  assert.deepEqual(seen,[]);
});
test('A signed local webhook exercises real request construction with no external services',async()=>{
  const h=await localHarness({book});
  try {
    for(const [message,stage] of [['Hello','direct'],['DESKTOP','enquiry'],['ASUS-T009 库存','enquiry'],
      ['我要 2 台 ASUS-T009','review'],['改成 3 台','review'],['确认订单','pdf_accepted'],['确认订单','no_order']])
      assert.equal((await h.turn(message)).stage,stage);
    assert.deepEqual(h.writes.map(w=>w.lines[0].quantity),['3']);
    assert.deepEqual(h.outgoing.slice(-4),['media','document','text','text']);
  } finally {await h.close();}
});
test('Local tests serialize simultaneous inputs and accept explicit confirmation with punctuation',async()=>{
  const h=await localHarness({book});
  try {
    const results=await Promise.all(['目录 DESKTOP','库存 ASUS-T009 UNIT HQ','我要2台ASUS-T009','确认订单！'].map(t=>h.turn(t)));
    assert.deepEqual(results.map(r=>r.stage),['enquiry','enquiry','review','pdf_accepted']);
    assert.equal(h.writes.length,1);
  } finally {await h.close();}
});
test('Different sender cannot see conversation history, internal route data cannot leak',async()=>{
  const f=fixture();
  await f.say('hi');
  await assert.rejects(f.say('stock','15550100003'));
  await f.say('price?');
  assert.deepEqual(f.turns[1].history,[{role:'user',text:'hi'},{role:'assistant',text:'Hello'}]);
  for(const text of [SALES_AGENT_ID, 'list_categories', 'read_catalogue', 'get_products', 'route_to_specialist']) {
    const bad=fixture({agents:{general:async()=>({text})}});
    await assert.rejects(bad.say('hi'));
    assert.equal(bad.delivered.length,0);
  }
});
test('Use verified order terms instead of catalogue prices and re-present edits in arrival order',async()=>{
  const f=fixture();
  const [first,next,last]=await Promise.all([f.say(purchase),f.say('make that 3'),f.say('confirm')]);
  assert.match(first.messages[0],/2 UNIT.*115.05/);
  assert.match(next.messages[0],/3 UNIT.*115.05/);
  assert.equal(last.invoice.totalAmount,'232.30');
  assert.equal(last.invoice.docKey,data.docKey);
  assert.equal(last.documentId,'msg');
  assert.equal(f.saved[0].lines[0].quantity,'3');
  assert.equal(f.saved[0].confirmed,true);
  assert.equal(f.saved[0].debtorCode,'D');
  assert.equal(f.saved[0].phone,phone);
  assert.doesNotMatch(last.messages[0],/delivered|87226169562434021/);
  assert.equal((await f.say('confirm')).stage,'no_order');
  assert.equal(f.saved.length,1);
});
test('Ambiguous or incomplete requests, generic yes, and changes without new confirmation cannot invoice',async()=>{
  for(const input of ['yes','ok','cancel','do not confirm','make that zero','confirm but change to 5']) {
    const f=fixture();
    await f.say(purchase);
    await f.say(input);
    await f.say('confirm order');
    assert.equal(f.saved.length,0);
  }
  const f=fixture();
  for (const input of ['confirm','Order 0 ASUS-T009','Order 2 ASUS-T009 UNIT OTHER','Order 2 UNKNOWN','confirm'])
    assert.notEqual((await f.say(input)).stage,'review');
  assert.equal(f.saved.length,0);
});
test('Order preview requires a unique key, supports multiple lines, and detects substituted items',async()=>{
  let previews=0;
  const p=orderMapping({prepareOrder:async({lines})=>{previews++;return {lines};}});
  const input={phone,message:'Order 2 ASUS-T009, 1 DELL-T005',records:[one,two]};
  assert.equal((await p(input)).lines.length,2);
  assert.equal(await p({...input,records:[one,two,{...one,location:'ALT'}]}),undefined);
  assert.equal(await p({phone,message:'Order 12',records:[{...one,itemCode:'2'}]}),undefined);
  assert.equal(previews,1);
  const changed=orderMapping({prepareOrder:async({lines})=>{lines[0].itemCode='SUBSTITUTED';return {lines};}});
  await assert.rejects(changed(input),/changed/);
});
test('Failed order presentation, an ambiguous match or a changed debtor blocks all saves',async()=>{
  for(const options of [{reject:true},{accounting:{matchDebtor:async()=>{throw Error('ambiguous');}}},
    {accounting:{matchDebtor:async()=>'D2'}}]) {
    const f=fixture(options);
    await f.say(purchase);
    await f.say('confirm');
    assert.equal(f.saved.length,0);
  }
});
test('An unverified save result cannot trigger export or a success message',async()=>{
  for(const value of [{}, {docNo:'not-a-proof',docKey:0}, {docNo:'unknown',docKey:'9223372036854775808'}]) {
    let exports=0;
    const f=fixture({accounting:{createInvoice:async()=>value,exportPdf:async()=>{exports++;}}});
    await f.say(purchase);
    const r=await f.say('confirm');
    assert.equal(r.stage,'unverified');
    assert.equal(exports,0);
    assert.doesNotMatch(r.messages[0],/was saved|submitted/);
  }
});
test('PDF failure keeps the verified invoice result without claiming delivery',async()=>{
  for(const options of [{accounting:{exportPdf:async()=>{throw Error('export');}}},
    {channel:{pdf:async()=>({accepted:false})}},{channel:{pdf:async()=>({accepted:true})}}]) {
    const f=fixture(options);
    await f.say(purchase);
    const r=await f.say('confirm');
    assert.equal(r.stage,'saved');
    assert.match(r.messages[0],/TEST-IV-42/);
    assert.doesNotMatch(r.messages[0],/submitted|delivered/);
    assert.equal(f.saved.length,1);
  }
});
