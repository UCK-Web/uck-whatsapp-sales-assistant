// Entirely local exercise. Replace Cloudflare's upgrade and transport with an
// in-memory pair. Keep the production Worker router, request/response matching,
// backoff, HTTP loopback listener, Meta signature validation and reply guards.
import {randomBytes, createHmac} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import worker,{WebhookRelay} from './cloudflare/relay.mjs';
import {workerMetadata} from './fixed-config.mjs';
import {connectRelay} from './relay-client.mjs';
import {createReplySession} from './reply.mjs';
import {PHONE_ID} from './meta.mjs';

export async function checkRelay() {
  const fixed={url:'https://offline.simulation.workers.dev/webhook',
    key:randomBytes(32).toString('hex'),verifyToken:randomBytes(32).toString('hex'),
    verified:false,paused:false,setVerified(){this.verified=true;},setPaused(v){this.paused=v;}};
  const env=Object.fromEntries(workerMetadata(fixed).bindings.map(b=>[b.name,b.text]));
  let client,peer,attempts=0,sends=0;
  const ctx={getWebSockets:()=>peer?[peer]:[]};
  const obj=new WebhookRelay(ctx);
  env.RELAY={idFromName:n=>n,get:()=>({
    fetch:(url,options)=>url==='https://internal/connect' ? new Response(null,{status:204}) :
      obj.fetch(new Request(url,options))
  })};
  class MemoryLink extends EventTarget {
    constructor(target,protocols) {
      super();
      client=this;attempts++;
      const req=new Request(target.replace('wss:','https:'),{headers:{
        Upgrade:'websocket','Sec-WebSocket-Protocol':protocols.join(', ')
      }});
      worker.fetch(req,env).then(response=>{
        if(client!==this)return;
        if(response.status!==204){this.dispatchEvent(new Event('error'));return;}
        peer={readyState:1,send:data=>this.dispatchEvent(new MessageEvent('message',{data}))};
        this.protocol=protocols[0];
        this.dispatchEvent(new Event('open'));
      });
    }
    send(data) { if(peer)obj.webSocketMessage(peer,data); }
    close(code=1000) {
      if(client!==this)return;
      if(peer)obj.webSocketClose(peer);
      peer=client=null;
      this.dispatchEvent(new CloseEvent('close',{code}));
    }
  }
  const session=createReplySession({fixed,relayConnect:options=>connectRelay({...options,WebSocketImpl:MemoryLink}),
    launch:()=>{throw Error('No public tunnel in local test');},
    createChat:()=>async text=>[text],
    transport:async()=>Response.json({messages:[{id:'local-test-'+(++sends)}]})});
  const check=(ok,stage)=>{if(!ok)throw Error('Local check failed at '+stage);};
  async function until(fn) {
    const deadline=Date.now()+4500;
    while(!fn() && Date.now()<deadline)await wait(15);
    check(fn(),'timed wait');
  }
  const call=(suffix='',options)=>worker.fetch(new Request(fixed.url+suffix,options),env);
  try {
    await session.start();
    await until(()=>session.status().connection==='online');
    const verify='?hub.mode=subscribe&hub.challenge=008142&hub.verify_token=';
    check((await call(verify+'0'.repeat(64))).status===403,'invalid challenge');
    const result=await call(verify+fixed.verifyToken);
    check(result.status===200 && await result.text()==='008142' && fixed.verified,'valid challenge');
    const recipient='15550100002',appSecret=randomBytes(16).toString('hex');
    check((await session.configure({recipient,appSecret,token:randomBytes(24).toString('hex'),mode:'chat'})).configured,'fixture');
    const payload=JSON.stringify({object:'whatsapp_business_account',entry:[{
      id:'2419841538763298',changes:[{field:'messages',value:{messaging_product:'whatsapp',
      metadata:{phone_number_id:PHONE_ID},messages:[{from:recipient,type:'text',id:'fixture-message',
      timestamp:String(Math.floor(Date.now()/1000)),text:{body:'Hello'}}]}}]}]});
    const signature='sha256='+createHmac('sha256',appSecret).update(payload).digest('hex');
    const post=(body=payload)=>call('',{method:'POST',body,headers:{'x-hub-signature-256':signature}});
    check((await post(payload+' ')).status===403 && sends===0,'tampered request');
    check((await post()).status===200,'signed request');
    await until(()=>sends===1 && session.status().replies===1);
    const before=session.status(),started=Date.now();
    client.close(1006);
    check(session.status().connection==='reconnecting' && (await post()).status===503,'offline');
    await until(()=>session.status().connection==='online');
    const elapsed=Date.now()-started;
    const after=session.status();
    check(attempts===2 && before.url===after.url && before.verifyToken===after.verifyToken &&
      after.expiresAt===0 && after.verified && after.chat,'reconnect');
    check((await post()).status===200,'duplicate');
    await wait(25);
    check(sends===1 && session.status().replies===1,'duplicate guard');
    return {pass:true,localOnly:true,elapsed,replies:sends};
  } finally {session.stop();}
}
if(import.meta.main)console.log(JSON.stringify(await checkRelay()));
