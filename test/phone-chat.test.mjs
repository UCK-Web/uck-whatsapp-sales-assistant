import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createPhoneChat,checkSalesCategories} from '../phone-chat.mjs';
import {SALES_AGENT_ID} from '../openai-client.mjs';

test('local category check uses the read-only test book and closes it even on failure',async()=>{
  let closed=0;
  const data={categories:[{ItemGroup:'A',itemCount:1}]};
  for(const fail of [false,true]){
    const check=checkSalesCategories(options=>{
      assert.deepEqual(options,{testReads:true,sdk:false,allowInvoice:false});
      return {async listCategories(){if(fail)throw Error('offline');return data;},close(){closed++;}};
    });
    if(fail)await assert.rejects(check,/offline/);
    else assert.deepEqual(await check,data);
  }
  assert.equal(closed,2);
});

async function setup(settings={},overrides={}) {
  const recipient='15550100002';
  const sent=[],writes=[];
  const controller=new AbortController();
  const channel=await createPhoneChat({
    recipient,signal:controller.signal,token:randomBytes(32).toString('hex'),
    data:{mode:'invoice',acUser:'TEST',acPassword:'',acBlank:true,enableInvoice:true,...settings},
    async transport(url,req) {
      if(url.endsWith('/media')){
        sent.push('media');return Response.json({id:'uploaded-pdf'});
      }
      const msg=JSON.parse(req.body);
      assert.equal(msg.to,recipient);
      sent.push(msg.type==='text'?msg.text.body:msg.document.id);
      return Response.json({messages:[{id:'accepted-'+sent.length}]});
    }
  },{
    apiKey:'fixture',allowInvoiceFlow:true,
    agentFactory:()=>({
      general:({message})=>message==='Hello'?{text:'Hello!'}:
        {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'sales'}},
      sales:async()=>({messages:['Your order request is being reviewed.']})
    }),
    bookFactory:options=>({
      matchDebtor:async()=> 'TEST-DEBTOR',
      async getProducts({keys}){return {records:keys};},
      async prepareOrder({lines}) {return {documentDate:'2026-12-29',currency:'MYR',debtorCode:'TEST-DEBTOR',
        lines:lines.map(l=>({...l,unitPrice:'2699.00'}))};},
      async createInvoice(input) {
        assert.equal(options.allowInvoice,true);
        writes.push(input);
        return {docKey:'987',docNo:'TEST-XYZ',currency:'MYR'};
      },
      async exportPdf(){return Buffer.from('%PDF-1.4 fake');},
      close(){}
    }),
    ...overrides
  });
  return {writes,sent,channel,controller,
    turn:(message,receivedAt=Date.now()+50)=>channel.turn({message,receivedAt,timestamp:Math.floor(receivedAt/1000)})};
}
const order='我要开单 1 个 ASUS-T009 UNIT HQ';
test('phone test cannot enable posting via request fields, even with valid-looking credentials',async()=>{
  let opened=0;
  const deps={allowInvoiceFlow:false,bookFactory(){opened++;}};
  await assert.rejects(setup({},deps),{code:'invoice_disabled'});
  await assert.rejects(setup({mode:'chat'},deps),{code:'invoice_disabled'});
  assert.equal(opened,0);
});
test('Phone sale requires fresh explicit confirmation after review. A test arm permits one invoice only',async()=>{
  const f=await setup();
  assert.equal((await f.turn('Hello')).stage,'direct');
  assert.equal((await f.turn('确认开票')).stage,'no_order');
  assert.equal((await f.turn(order)).stage,'review');
  assert.match(f.sent.at(-2),/TESTING COMPANY.*\nASUS-T009.*1 UNIT/s);
  assert.equal((await f.turn('改为 2 台')).stage,'review');
  assert.equal((await f.turn('确认开票',1)).stage,'review');
  assert.equal((await f.turn('确认')).stage,'review');
  assert.equal(f.writes.length,0);
  const posted=await f.turn('确认开票');
  assert.equal(posted.stage,'pdf_accepted');
  assert.equal(f.writes[0].lines[0].quantity,'2');
  assert.deepEqual(f.sent.slice(-3,-1),['media','uploaded-pdf']);
  assert.equal(f.channel.used,true);
  assert.equal((await f.turn(order)).error,'invoice');
  await f.turn('确认开票');
  assert.equal(f.writes.length,1);
});
test('Query mode never posts and disarming invalidates outstanding confirmations',async()=>{
  const q=await setup({mode:'chat'});
  await q.turn(order);await q.turn('确认开票');
  assert.equal(q.writes.length,0);
  const f=await setup();
  await f.turn(order);f.controller.abort();
  await assert.rejects(f.turn('确认开票'));
  assert.equal(f.writes.length,0);
});
test('Missing project key, unmatched debtor and absent test approval block activation',async()=>{
  await assert.rejects(setup({enableInvoice:false}),{code:'sdk'});
  await assert.rejects(setup({acBlank:false}),{code:'sdk'});
  await assert.rejects(setup({},{apiKey:''}),{code:'openai_key'});
  await assert.rejects(setup({},{bookFactory:()=>({matchDebtor:async()=>null,close(){}})}),{code:'debtor'});
});
