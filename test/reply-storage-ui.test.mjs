import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';

const html=readFileSync(new URL('../public/reply.html',import.meta.url),'utf8');
const js=readFileSync(new URL('../public/reply.js',import.meta.url),'utf8');

// Exercise the actual UI script against simulated status polls. No server or credentials required.
async function page() {
  const fields={};
  for(const [,id] of html.matchAll(/\bid="([\w-]+)"/g)) {
    fields[id]={value:'',textContent:'',children:[],focus(){},removeAttribute(){}};
  }
  fields.config.reset=()=>{
    fields.mode.value='auto';
    fields.rememberMeta.checked=false;
    fields.token.value=fields.appSecret.value='';
  };
  fields.config.reset();
  const response={state:'ready',fixed:true,verified:true,connection:'online',url:'https://example.invalid/webhook',
    rememberSupported:true,openaiConfigured:true,configured:false,participants:[]};
  const posted=[];
  let poll;
  runInNewContext(js,{
    document:{getElementById:id=>fields[id]},window:{addEventListener(){}},
    setInterval(fn){poll=fn;},
    async fetch(path,options){
      if (options.method==='POST') {
        posted.push(JSON.parse(options.body));
        return {ok:true, json:async()=>({error:'storage'})};
      }
      return {ok:true, json:async()=>({...response})};
    }
  });
  await tick();
  async function submit(){
    fields.appSecret.value='fa'.repeat(16);
    fields.token.value='simulated-only-'.repeat(3);
    fields.config.onsubmit({preventDefault(){}});
    await tick();
    return posted.at(-1);
  }
  return {fields,response,poll,submit};
}

test('Windows storage is opt-in, survives polling, and does not echo failed credentials',async()=>{
  const {fields:f,poll,submit}=await page();
  assert.doesNotMatch(html.match(/<input id="rememberMeta"[^>]+>/)[0],/\bchecked\b/);
  assert.equal(f.rememberOption.hidden,false);
  assert.equal((await submit()).rememberMeta,undefined);
  f.rememberMeta.checked=true;
  f.rememberMeta.onchange();
  await poll();
  const payload=await submit();
  assert.equal(payload.autoEnroll,true);
  assert.equal(payload.rememberMeta,true);
  assert.equal(f.appSecret.value+f.token.value,'');
  assert.match(f.formError.textContent,/加密凭据/);
  assert.doesNotMatch(f.formError.textContent,/simulated|fafafa/);
});

test('only verified, active fixed profiles with automatic replies offer credential storage',async()=>{
  const {fields:f,response,poll,submit}=await page();
  for(const [key,value] of Object.entries({fixed:false,verified:false,rememberSupported:false,pending:true,connection:'stopped'})){
    const previous=response[key];
    f.rememberMeta.checked=true;
    response[key]=value;
    await poll();
    assert.ok(f.rememberOption.hidden && f.rememberMeta.disabled && !f.rememberMeta.checked,key);
    response[key]=previous;
    await poll();
  }
  for (const mode of ['chat','hello']) {
    f.mode.value=mode;
    f.mode.onchange();
    assert.ok(f.rememberOption.hidden && f.rememberMeta.disabled);
    f.recipient.value='15550100001';
    assert.equal((await submit()).rememberMeta,undefined);
  }
  Object.assign(response,{configured:true,chat:true,autoEnroll:true,metaSaved:true});
  await poll();
  assert.match(f.replyHint.textContent,/已加密保存.*暂停连接.*删除/);
  f.rearm.onclick();
  assert.match(f.resetNotice.textContent,/删除已保存/);
  f.rememberMeta.checked=true;
  f.rememberMeta.onchange();
  assert.doesNotMatch(f.resetNotice.textContent,/删除已保存/);
  Object.assign(response,{configured:false,metaSaved:false,restoreFailed:true});
  await poll();
  assert.match(f.replyHint.textContent,/未能恢复/);
});
