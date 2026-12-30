import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,readdirSync,unlinkSync,rmdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareProfile,readProfile} from '../fixed-config.mjs';
import {createReplySession} from '../reply.mjs';
import {createApp} from '../server.mjs';
import {PHONE_ID} from '../meta.mjs';

const auto={mode:'chat',autoEnroll:true,appSecret:'ab'.repeat(16),token:'offline-fixture-'.repeat(3)};
const optedIn={...auto,rememberMeta:true};
const record={appSecret:auto.appSecret,token:auto.token,waba:'2419841538763298',phoneId:PHONE_ID};
const profile=()=>({
  url:'https://uck-whatsapp-webhook.fixture.workers.dev/webhook',key:'11'.repeat(32),
  verifyToken:'22'.repeat(32),pending:false,paused:false,verified:true,
  setPaused(value){this.paused=value;},
  saveMeta(value){this.saved={...value};},
  loadMeta(){return this.saved??null;},
  forgetMeta(){delete this.saved;}
});
function fixture(t,fixed,options={}){
  const session=createReplySession({
    fixed,createChat:()=>async()=>['fixture'],
    relayConnect({onState}){onState('online');return {close(){onState('stopped');}};},
    transport:()=>assert.fail('unexpected remote request'),launch:()=>assert.fail('unexpected tunnel'),
    ...options
  });
  t.after(()=>session.stop());
  return session;
}
function assertSafe(status){
  assert.equal(status.metaStorageVersion,1);
  for(const plain of [auto.appSecret,auto.token,record.waba,record.phoneId]) {
    assert.ok(!JSON.stringify(status).includes(plain));
  }
}

test('only explicit automatic enrolment on a verified fixed callback can persist',async t=>{
  const fixed=profile(),session=fixture(t,fixed);
  assert.equal(session.status().rememberSupported,false);
  await session.start();
  assert.equal(session.status().rememberSupported,true);
  assert.equal((await session.configure(auto)).metaSaved,false);
  assert.equal(fixed.saved,undefined);
  for(const patch of [{rememberMeta:'true'},{token:''},{appSecret:'bad'},{mode:'invoice'},
    {autoEnroll:false,recipient:'15550100002'},{mode:'hello',autoEnroll:false,recipient:'15550100002'}]){
    assert.ok((await session.configure({...optedIn,...patch})).error);
    assert.equal(fixed.saved,undefined);
  }
  const local=fixture(t,profile());
  await local.start({localOnly:true});
  assert.equal(local.status().rememberSupported,false);
  assert.deepEqual(await local.configure(optedIn),{error:'storage'});
  const unverified=fixture(t,{...profile(),verified:false,saved:record});
  await unverified.start();
  assert.equal(unverified.status().configured,false);
  assert.deepEqual(await unverified.configure(optedIn),{error:'storage'});
});

test('cold start restores only credentials, explicit pause forgets, manual resume starts unarmed',async t=>{
  const fixed=profile(),session=fixture(t,fixed);
  await session.start();
  const result=await session.configure({...optedIn,unexpected:'do not save'});
  assertSafe(result);
  assert.equal(result.metaSaved,true);
  assert.deepEqual(fixed.saved,record);
  session.stop();
  assert.equal(session.status().metaSaved,false);
  assert.deepEqual(fixed.saved,record);
  fixed.saveMeta=()=>assert.fail('restoration must not rewrite stored credentials');
  const resumed=fixture(t,fixed);
  const status=await resumed.start();
  assertSafe(status);
  assert.ok(status.configured && status.autoEnroll && status.metaSaved && !status.restoreFailed);
  assert.deepEqual(status.participants,[]);
  assert.equal(status.replies,0);
  resumed.stop('stopped',{pause:true});
  assert.equal(fixed.paused,true);
  assert.equal(fixed.saved,undefined);
  assert.equal((await resumed.start()).configured,false);
});

test('failed writes and rejected replacements preserve running state, successful opt-out forgets',async t=>{
  const fixed=profile(),session=fixture(t,fixed);
  await session.start();
  const before=await session.configure(optedIn);
  const forget=fixed.forgetMeta;
  fixed.saveMeta=fixed.forgetMeta=()=>{throw Error(auto.token);};
  for(const config of [{...optedIn,token:'another-'.repeat(5)},auto]){
    assert.deepEqual(await session.configure(config),{error:'storage'});
    assert.deepEqual(session.status(),before);
    assert.deepEqual(fixed.saved,record);
  }
  fixed.forgetMeta=forget;
  const single={mode:'hello',recipient:'15550100002',appSecret:auto.appSecret,token:auto.token};
  assert.equal((await session.configure(single)).metaSaved,false);
  assert.equal(fixed.saved,undefined);
  session.stop();
  assert.equal((await session.start()).configured,false);
});

test('paused profile stays closed after failed deletion, even across restarts',async t=>{
  const fixed=profile(),session=fixture(t,fixed);
  await session.start();
  await session.configure(optedIn);
  const forget=fixed.forgetMeta;
  fixed.forgetMeta=()=>{throw Error(auto.token);};
  assert.deepEqual(session.stop('stopped',{pause:true}),{error:'storage'});
  assert.ok(fixed.paused && !session.status().configured);
  const next=fixture(t,fixed);
  assert.equal((await next.start()).configured,false);
  assert.equal(fixed.paused,true);
  fixed.forgetMeta=forget;
  assert.equal((await next.start()).configured,false);
  assert.equal(fixed.saved,undefined);
  assert.equal(fixed.paused,false);
});

test('unreadable, wrong-account, malformed or unusable records never arm or leak credentials',async t=>{
  for (const saved of [{...record,waba:'other'},{...record,phoneId:'other'},{...record,token:''},
    {...record,appSecret:'bad'},'unreadable',record]){
    const fixed=profile();
    fixed.loadMeta=()=>{if(saved==='unreadable')throw Error(auto.token);return saved;};
    const session=fixture(t,fixed,saved===record?{createFlow:()=>assert.fail(),keyReady:()=>false}:{});
    const status=await session.start();
    assertSafe(status);
    assert.ok(!status.configured && !status.metaSaved && status.restoreFailed);
    if(saved!==record) assert.equal((await session.configure(auto)).restoreFailed,false);
  }
});

test('loopback server automatically restores at startup only and keeps opt-in on normal shutdown',async t=>{
  const fixed={...profile(),saved:record},session=fixture(t,fixed);
  const server=createApp({fixed,replySession:session});
  t.after(()=>{server.closeAllConnections();server.close();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const current=await (await fetch(origin+'/local/reply')).json();
  assertSafe(current);
  assert.ok(current.configured && current.autoEnroll && current.metaSaved);
  const res=await fetch(origin+'/local/stop',{method:'POST',body:'{}',
    headers:{origin,'content-type':'application/json','x-uck-local':'1'}});
  assert.deepEqual(await res.json(),{stopped:true});
  assert.equal(session.status().configured,false);
  assert.deepEqual(fixed.saved,record);
});

test('Windows CurrentUser DPAPI seals a temporary fixture and rejects a copied or damaged record',
  {skip:process.platform!=='win32'},t=>{
    const makeProfile=()=>{
      const dir=mkdtempSync(join(tmpdir(),'uck-wa-fixture-'));
      t.after(()=>{for(const name of readdirSync(dir))unlinkSync(join(dir,name));rmdirSync(dir);});
      prepareProfile(profile().url,dir);
      const p=readProfile(dir);
      p.setActive(true);
      assert.throws(()=>p.saveMeta(record));
      p.setVerified();
      return {p,dir,path:join(dir,'auto-reply.dpapi')};
    };
    const a=makeProfile(),b=makeProfile();
    a.p.saveMeta(record);
    const sealed=readFileSync(a.path);
    assert.ok(!sealed.includes(auto.token) && !sealed.includes(auto.appSecret));
    assert.deepEqual(readProfile(a.dir).loadMeta(),record);
    writeFileSync(b.path,sealed);
    assert.throws(()=>b.p.loadMeta());
    writeFileSync(a.path,'corrupt');
    assert.throws(()=>a.p.loadMeta());
    a.p.forgetMeta();
    assert.equal(a.p.loadMeta(),null);
  });
