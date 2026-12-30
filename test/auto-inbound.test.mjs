import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createReplySession} from '../reply.mjs';
import {createPhoneChat} from '../phone-chat.mjs';
import {PHONE_ID} from '../meta.mjs';
import {SALES_AGENT_ID} from '../openai-client.mjs';

const phones=['15550100001','15550100002','15550100003','15550100004','15550100005','15550110001'];
const [a,b]=phones;
const auto={mode:'chat',autoEnroll:true,appSecret:'ab'.repeat(16),token:'offline-test-token-'.repeat(2)};
const text=(from,id,body=id)=>({from,id,type:'text',text:{body},timestamp:String(Math.floor(Date.now()/1000))});
async function until(done){
  const end=Date.now()+3500;
  while(!done() && Date.now()<end) await delay(8);
  assert.ok(done(),'expected local event to finish');
}

// Only loopback traffic. Use the real per-phone histories and the real outbound text envelope.
async function fixture(t,key=true){
  const turns=[],sends=[],opened=[],closed=[],pause=Promise.withResolvers();
  const session=createReplySession({
    keyReady:()=>key,
    async transport(_url,options){
      const {to,text}=JSON.parse(options.body);
      sends.push([to,text.body]);
      if(text.body==='reply:denied') return Response.json({error:{code:131030}},{status:400});
      return Response.json({messages:[{id:'out-'+sends.length}]});
    },
    createFlow(options){
      const phone=options.recipient;
      return createPhoneChat(options,{
        apiKey:'offline-fixture',
        bookFactory(settings){
          opened.push([phone,settings]);
          return {close(){closed.push(phone);},
            async listCategories(){return {categories:[{ItemGroup:'LAPTOP',itemCount:16}]};},
            async readCatalogue(){return {records:[{itemCode:'TEST1',unit:'UNIT'}],nextOffset:null};},
            async getProducts({keys}){return {records:[{...keys[0],unitPrice:'25.00',onHand:'3'}]};}
          };
        },
        agentFactory:()=>({
          async general({message,history}){
            turns.push({phone,message,history});
            if(message==='pause') await pause.promise;
            if(message==='目前有卖什么产品' || message==='笔记本多少钱？还有多少？')
              return {tool:'route_to_specialist',arguments:{agent_id:SALES_AGENT_ID,intent:'sales'}};
            return {text:'reply:'+message};
          },
          async sales({history,list_categories,read_catalogue,get_products}){
            if (!history.length) {
              const {categories:[group]}=await list_categories({});
              return {messages:[group.ItemGroup+' '+group.itemCount]};
            }
            const ItemGroup=history.at(-1).text.split(' ')[0];
            const {records:[item]}=await read_catalogue({ItemGroup,offset:0});
            const {records:[stock]}=await get_products({keys:[{ItemCode:item.itemCode,UOM:item.unit,Location:'HQ'}]});
            return {messages:[ItemGroup+' '+stock.unitPrice+' '+stock.onHand]};
          }
        })
      });
    }
  });
  t.after(()=>{session.stop();pause.resolve();});
  await session.start({localOnly:true});
  async function post(messages,{waba='2419841538763298',phoneId=PHONE_ID,secret=auto.appSecret,statuses=[]}={}){
    const value={messaging_product:'whatsapp',metadata:{phone_number_id:phoneId},messages,statuses};
    const body=JSON.stringify({object:'whatsapp_business_account',entry:[{id:waba,changes:[{field:'messages',value}]}]});
    const signature=createHmac('sha256',secret).update(body).digest('hex');
    const response=await fetch('http://127.0.0.1:'+session.port+'/webhook',{method:'POST',redirect:'error',body,
      headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+signature}});
    await response.text();
    assert.equal(response.ok,secret===auto.appSecret);
  }
  return {session,turns,sends,opened,closed,post,resume:pause.resolve,status:()=>session.status()};
}

test('automatic admission requires explicit chat mode, credentials, a key and no manual list',async t=>{
  const {session,status,opened,sends}=await fixture(t);
  for(const patch of [{mode:'hello'},{mode:'invoice'},{enableInvoice:true},{recipient:a},{recipients:[a]},
    {autoEnroll:'true'},{autoEnroll:false},{token:''},{appSecret:''}]){
    await session.configure({...auto,...patch});
    assert.equal(status().configured,false);
  }
  const missing=await fixture(t,false);
  await missing.session.configure(auto);
  assert.equal(missing.status().configured,false);
  const ready=await session.configure(auto);
  assert.ok(ready.autoEnroll && ready.configured && ready.chat && !ready.invoice);
  assert.deepEqual(ready.participants,[]);
  assert.deepEqual(opened,[]);
  assert.deepEqual(sends,[]);
});

test('only signed individual text messages on the expected test account can open a chat',async t=>{
  const {session,post,status,opened,turns}=await fixture(t);
  await session.configure(auto);
  for(const options of [{secret:'bad'},{phoneId:'unrelated'},{waba:'unrelated'}])await post([text(a,'ignored')],options);
  await post([
    ...['','+15550100001','invalid','15556678471',null].map((phone,i)=>text(phone,'invalid'+i)),
    {...text(a,'group'),group_id:'group1'},{...text(a,'group2'),recipient_type:'group'},
    {...text(a,'photo'),type:'image'},text(a,'blank',' '),text(a,'','hello'),
    {...text(a,'old'),timestamp:'1000000000'}
  ],{statuses:[{id:'not-sent',recipient_id:b,status:'delivered'}]});
  assert.deepEqual(status().participants,[]);
  assert.deepEqual(opened,[]);
  assert.deepEqual(turns,[]);
});

test('six inbound senders have separate queues and histories, including matching suffixes and duplicate IDs',async t=>{
  const {session,post,status,opened,turns,sends,resume}=await fixture(t);
  await session.configure(auto);
  const first=phones.map((phone,i)=>text(phone,'first',i?'hello'+i:'pause'));
  await post([...first,...first,...phones.map(phone=>text(phone,'next'))]);
  await until(()=>status().replies===10);
  assert.ok(sends.every(([to])=>to!==a));
  resume();
  await until(()=>status().replies===12);
  assert.equal(status().participants.length,6);
  assert.equal(opened.length,6);
  for(const [i,phone] of phones.entries()){
    const initial=first[i].text.body;
    assert.deepEqual(opened.find(([owner])=>owner===phone)[1],{testReads:true,sdk:false,allowInvoice:false});
    assert.deepEqual(sends.filter(([to])=>to===phone),[[phone,'reply:'+initial],[phone,'reply:next']]);
    assert.deepEqual(turns.filter(x=>x.phone===phone).map(x=>x.history),[[],
      [{role:'user',text:initial},{role:'assistant',text:'reply:'+initial}]]);
    assert.ok(!JSON.stringify(status()).includes(phone));
  }
});

test('Meta 131030 stops further AI calls only for that sender until reconfigured',async t=>{
  const {session,post,status,turns,sends,closed}=await fixture(t);
  await session.configure(auto);
  await post([text(a,'denied'),text(a,'queued')]);
  await until(()=>status().participants.some(p=>p.code===131030));
  await post([text(a,'again'),text(b,'allowed')]);
  await until(()=>sends.some(([to])=>to===b));
  assert.equal(turns.filter(x=>x.phone===a).length,1);
  assert.deepEqual(sends,[[a,'reply:denied'],[b,'reply:allowed']]);
  await session.configure(auto);
  assert.deepEqual(status().participants,[]);
  assert.ok(closed.includes(a) && closed.includes(b));
  await post([text(a,'denied'),text(b,'allowed')]); // Redelivery from before reconfiguration.
  assert.deepEqual(status().participants,[]);
  await post([text(a,'verified'),text(b,'fresh')]);
  await until(()=>status().replies===2);
  assert.ok(turns.slice(-2).every(x=>x.history.length===0));
  assert.ok(sends.some(([to,msg])=>to===a && msg==='reply:verified'));
});

test('new direct senders can browse and follow up with Sales, but cannot post invoices',async t=>{
  const {session,post,status,turns,sends}=await fixture(t);
  await session.configure(auto);
  await post([text(a,'intro','目前有卖什么产品')]);
  await until(()=>status().replies===1);
  assert.deepEqual(status().lastTools,['list_categories']);
  await post([text(b,'other','hello'),text(a,'details','笔记本多少钱？还有多少？')]);
  await until(()=>status().replies===3);
  const person=status().participants[0];
  assert.equal(person.lastAgent,'Sales Agent');
  assert.deepEqual(person.lastTools,['read_catalogue','get_products']);
  assert.deepEqual(sends.filter(([to])=>to===a),[[a,'LAPTOP 16'],[a,'LAPTOP 25.00 3']]);
  assert.deepEqual(turns.find(t=>t.phone===b).history,[]);
  await post([text(a,'order','确认开票')]);
  await until(()=>status().replies===4);
  assert.match(sends.at(-1)[1],/未开单/);
  assert.equal(turns.length,3);
  assert.equal(status().invoice,false);
});

test('a delayed 131030 receipt only mutes its matching phone and outbound ID',async t=>{
  const {session,post,status,turns}=await fixture(t);
  await session.configure(auto);
  await post([text(a,'first')]);
  await until(()=>status().replies===1);
  await post([text(b,'first')]);
  await until(()=>status().replies===2);
  const denied={id:'out-1',status:'failed',errors:[{code:131030}]};
  await post([],{statuses:[{...denied,recipient_id:b},{...denied,recipient_id:a}]});
  await post([text(a,'again'),text(b,'again')]);
  await until(()=>status().replies===3);
  assert.deepEqual(turns.map(turn=>turn.phone),[a,b,b]);
});
