import {createHmac,randomBytes} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {createRev09Backend} from './rev09.mjs';
import {confirmed} from './conversation.mjs';
import {createAutoCount} from './autocount/index.mjs';
import {SALES_AGENT_ID} from './openai-client.mjs';
import {PHONE_ID} from './meta.mjs';

// Deterministic inputs for repeatable local testing. Never used as a fallback
// for a failed model call. All test recipients, orders and invoices are fictional.
const sender='15550100002';
const key={ItemCode:'ASUS-T009',UOM:'UNIT',Location:'HQ'};
const lookup={keys:[key]};
const countPattern=/^(?:改为|改成|make that\s+)\s*([1-9]\d*)\s*(?:台|件)?$/i;
const purchase=/^(?:我要|订购|买|order\s+)\s*([1-9]\d*)\s*(?:台|件)?\s*ASUS-T009(?:\s+UNIT\s+HQ)?$/i;
const item=/ASUS-T009/i;
const browse=/^(?:DESKTOP|台式机|显示台式机|台式机目录|(?:目录|catalogue)\s+(\S+))$/i;
const exactProduct=/^(?:库存|商品|stock|product)\s+(\S+)\s+(\S+)\s+(\S+)$/iu;
const previousOrder=history=>history.at(-1)?.role==='assistant' &&
  /ASUS-T009/.test(history.at(-1).text) && /确认订单|confirm order/.test(history.at(-1).text);
const neat=x=>x==null?'未提供':String(x).replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');
const localAgents={
  general({message,history}) {
    if (/^(?:hello|hi|你好)[!！.。]?$/i.test(message)) return {text:'你好！需要查询商品、库存，还是下单？'};
    const intent=browse.test(message)?'browse':confirmed(message)?'confirmation':
      purchase.test(message) || (countPattern.test(message)&&previousOrder(history))?'order':
      item.test(message)||exactProduct.test(message)?'product':null;
    if(!intent) return {text:'本机演示可输入「目录 DESKTOP」「库存 ASUS-T009 UNIT HQ」或「我要 2 台 ASUS-T009」。'};
    return {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent}};
  },
  async sales({intent,history,message,read_catalogue,get_products}) {
    if(intent==='confirmation') return {messages:[history.at(-1).verifiedReply]};
    if(intent==='browse') {
      const group=message.match(browse)[1]??'DESKTOP';
      const page=await read_catalogue({ItemGroup:group,offset:0});
      return {messages:[group+' 本页商品数 '+page.records.length,
        page.records.map(r=>r.itemCode+' ('+r.unit+')').join('、') || '没有匹配的商品。']};
    }
    const selected=message.match(exactProduct);
    const [p]=(await get_products(selected?{keys:[{ItemCode:selected[1],UOM:selected[2],Location:selected[3]}]}:lookup)).records;
    if(!p) return {messages:['未找到对应的商品记录。']};
    const available=p.available==null?'未单独提供可用库存。':'可用库存 '+neat(p.available)+' '+p.unit+'。';
    return {messages:[p.itemCode+' · '+p.location+' · 目录单价 '+neat(p.unitPrice),
      '账面库存 '+neat(p.onHand)+' '+p.unit+'。'+available]};
  }
};

export async function localHarness({book}={}) {
  if(!book) throw Error('Test reader required');
  const events=[],writes=[],outgoing=[];
  const secret=randomBytes(32).toString('hex');
  const verifyToken=randomBytes(24).toString('hex');
  // This object has no AutoCount SDK handle. Simulated invoice data cannot be saved.
  const accounting={
    async prepareOrder({lines}) {
      // Fictional terms, independent of the catalogue price and any real debtor.
      assert.ok(lines.every(l=>l.itemCode===key.ItemCode && l.unit===key.UOM && l.location===key.Location));
      return {debtorCode:'DEMO-DEBTOR',currency:'MYR',documentDate:'2026-12-29',
        lines:lines.map(line=>({...line,unitPrice:'2699.00',discount:null,taxCode:null}))};
    },
    matchDebtor:async phone=>phone===sender?'DEMO-DEBTOR':null,
    async createInvoice(order) {
      assert.equal(order.confirmed,true);
      writes.push(structuredClone(order));
      return {docKey:String(writes.length),docNo:'SIM-'+writes.length,currency:order.currency};
    },
    async exportPdf() {return Buffer.from('%PDF-1.4\n% transport test only\n%%EOF');}
  };
  const transport=async (url,req)=>{
    if(String(url).endsWith('/media')) {
      assert.equal(req.body.get('type'),'application/pdf');
      outgoing.push('media');
      return Response.json({id:'sim-media'});
    }
    const body=JSON.parse(req.body);
    assert.equal(body.to,sender);
    if(body.type==='document') assert.equal(body.document.id,'sim-media');
    outgoing.push(body.type);
    return Response.json({messages:[{id:'sim-msg-'+outgoing.length}]});
  };
  let pending;
  const server=createRev09Backend({recipient:sender,appSecret:secret,verifyToken,
    token:'local-simulation-not-a-token-0000',transport,book,agents:localAgents,accounting,
    onResult(result){events.push(result);pending.resolve(result);},
    onError(error){pending.reject(error);}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/webhook';
  const check=await fetch(url+'?'+new URLSearchParams({
    'hub.mode':'subscribe','hub.verify_token':verifyToken,'hub.challenge':'00029'
  }),{redirect:'error'});
  assert.equal(await check.text(),'00029');
  async function turn(message) {
    if(typeof message!=='string'||!message.trim()||message.length>4096) throw Error('Invalid test input');
    const raw=JSON.stringify({object:'whatsapp_business_account',entry:[{id:'2419841538763298',
      changes:[{field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:PHONE_ID},
        messages:[{id:'wamid.sim.'+events.length,from:sender,type:'text',text:{body:message}}]}}]}]});
    pending=Promise.withResolvers();
    const signature='sha256='+createHmac('sha256',secret).update(raw).digest('hex');
    const [res,result]=await Promise.all([fetch(url,{method:'POST',redirect:'error',body:raw,
      headers:{'content-type':'application/json','x-hub-signature-256':signature}}),pending.promise]);
    assert.equal(res.status,200);
    await res.text();
    assert.equal(result.textAccepted,true);
    return result;
  }
  let serial=Promise.resolve();
  return {turn(message) {
    const task=serial.then(()=>turn(message));
    serial=task.catch(()=>{});
    return task;
  },events,writes,outgoing,close:()=>new Promise(resolve=>server.close(resolve))};
}

export async function checkLocal({interactive=false}={}) {
  const book=createAutoCount({testReads:true,sdk:false,allowInvoice:false});
  const run=await localHarness({book});
  const show=async text=>{
    const r=await run.turn(text);
    console.log('\n> '+text+'\n['+r.agent+' · 模拟'+(r.tools.length?' / '+r.tools.join(', '):'')+'] '+r.messages.join('\n'));
    return r;
  };
  console.log('ABC_TESTING 只读 | 本机规则模拟 Agent、开票及 WhatsApp。不会发送或保存任何单据。');
  try {
    assert.equal((await show('Hello')).stage,'direct');
    assert.deepEqual((await show('DESKTOP')).tools,['read_catalogue']);
    assert.deepEqual((await show('ASUS-T009 库存')).tools,['get_products']);
    assert.equal((await show('我要 2 台 ASUS-T009')).stage,'review');
    assert.equal((await show('改成 3 台')).stage,'review');
    assert.equal(run.writes.length,0);
    assert.equal((await show('确认订单')).stage,'pdf_accepted');
    assert.equal(run.writes.length,1);
    assert.equal(run.writes[0].lines[0].quantity,'3');
    assert.deepEqual(run.outgoing.slice(-3),['media','document','text']);
    assert.equal((await show('确认订单')).stage,'no_order');
    assert.equal(run.writes.length,1);
    console.log('\nPASS   7 个本机消息步骤通过，AutoCount 实际写入 0 张。模拟编号 SIM-1 只用于本次测试。');
    if(interactive) {
      const rl=createInterface({input:process.stdin,output:process.stdout});
      try {
        console.log('可以继续输入上面的示例，或输入「目录 LAPTOP」「库存 HP-T008 UNIT HQ」。货号、单位和地点须与账套大小写一致。输入 exit 结束。');
        for(;;) {
          const line=(await rl.question('> ')).trim();
          if(line==='exit') break;
          if(line) {
            try { await show(line); }
            catch {console.log('请检查货号、单位、地点与账套的连接。未开单。');}
          }
        }
      } finally {rl.close();}
    }
  } finally {await run.close();}
}
if(import.meta.main) {
  try {await checkLocal({interactive:process.argv.includes('--chat')});}
  catch(error) {console.error('本机检查未完成，请检查测试账套、货号与连接程序。',error.code??error.message);process.exitCode=1;}
}
