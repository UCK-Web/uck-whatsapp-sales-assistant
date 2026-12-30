// Local preparation is separate from activation. Neither action deploys a
// Worker, edits Meta, registers a Windows startup entry or sends an API call.
import {randomBytes,createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,existsSync,renameSync,unlinkSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const profileDir=fileURLToPath(new URL('./.tools/fixed-webhook/',import.meta.url));
const hash=value=>createHash('sha256').update(value).digest('hex');
const name='uck-whatsapp-webhook';
const origin=/^https:\/\/uck-whatsapp-webhook\.[a-z0-9-]{1,63}\.workers\.dev\/webhook$/;
function protect(data,decrypt=false) {
  if(process.platform!=='win32')throw Error('Windows user profile required');
  const op=decrypt?'Unprotect':'Protect';
  const script="$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "+
    '$a=[Convert]::FromBase64String([Console]::In.ReadToEnd()); '+
    '$b=[System.Security.Cryptography.ProtectedData]::'+op+'($a,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); '+
    '[Console]::Write([Convert]::ToBase64String($b))';
  const res=spawnSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script],{
      input:Buffer.from(data).toString('base64'),encoding:'utf8',windowsHide:true,timeout:15000});
  if(res.status!==0 || !res.stdout?.trim())throw Error('Unable to access protected local profile');
  return Buffer.from(res.stdout.trim(),'base64');
}
export function prepareProfile(url,dir=profileDir) {
  if(!origin.test(url))throw Error('Invalid fixed callback address');
  mkdirSync(dir,{recursive:true});
  const file=join(dir,'relay.dpapi');
  if(!existsSync(file)){
    const settings={url,key:randomBytes(32).toString('hex'),verifyToken:randomBytes(32).toString('hex')};
    writeFileSync(file,protect(JSON.stringify(settings)),{flag:'wx'});
  }
  const s=readProfile(dir);
  if(s.url!==url)throw Error('Existing profile belongs to another callback');
  return {url:s.url,pending:s.pending};
}
function mark(path,enabled,id) {
  if(!enabled) {
    try {unlinkSync(path);} catch(e) {if(e.code!=='ENOENT')throw e;}
    return;
  }
  const tmp=path+'.'+randomBytes(6).toString('hex');
  try {
    writeFileSync(tmp,id,{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,path);
  } catch(e) {
    if(e.code!=='EEXIST')try {unlinkSync(tmp);} catch {}
    throw e;
  }
}
export function readProfile(dir=profileDir) {
  const file=join(dir,'relay.dpapi');
  if(!existsSync(file))return null;
  const {url,key,verifyToken}=JSON.parse(protect(readFileSync(file),true).toString('utf8'));
  if(!origin.test(url)||![key,verifyToken].every(v=>typeof v==='string' && /^[0-9a-f]{64}$/.test(v)))
    throw Error('Invalid local relay profile');
  const id=hash(url+hash(key)+hash(verifyToken));
  const check=field=>{
    try {return readFileSync(join(dir,field),'utf8')===id;}
    catch(e) {if(e.code==='ENOENT')return false; throw e;}
  };
  // Independent of the relay key. Only an explicitly armed, verified profile can
  // read or write this file. Never persist a chat, phone list or request body.
  const metaPath=join(dir,'auto-reply.dpapi');
  const requireActive=()=>{
    if(!check('activated') || check('paused') || !check('verified')) throw Error('Inactive callback');
  };
  return {
    url,key,verifyToken,pending:!check('activated'),paused:check('paused'),verified:check('verified'),
    saveMeta({appSecret,token,waba,phoneId}) {
      requireActive();
      const json=JSON.stringify({kind:'auto-reply-v1',profile:id,waba,phoneId,appSecret,token});
      const sealed=protect(json);
      if(protect(sealed,true).toString('utf8')!==json) throw Error('Unable to verify saved credentials');
      requireActive();
      mark(metaPath,true,sealed);
    },
    loadMeta() {
      requireActive();
      let sealed;
      try {sealed=readFileSync(metaPath);}
      catch(e) {if(e.code==='ENOENT')return null; throw e;}
      if(!sealed.length || sealed.length>16384)throw Error('Invalid saved credentials');
      const data=JSON.parse(protect(sealed,true).toString('utf8'));
      if(data?.kind!=='auto-reply-v1' || data.profile!==id)throw Error('Wrong callback profile');
      requireActive();
      const {appSecret,token,waba,phoneId}=data;
      return {appSecret,token,waba,phoneId};
    },
    forgetMeta() {mark(metaPath,false);},
    setPaused(value) {mark(join(dir,'paused'),value,id);this.paused=value;},
    setVerified() {if(!this.verified) mark(join(dir,'verified'),true,id);this.verified=true;},
    setActive(value) {
      mark(join(dir,'activated'),value,id);
      this.pending=!value;
      if(!value)this.forgetMeta();
    }
  };
}
// Deployment input contains only public hostname and high-entropy secret digests.
// New namespace migrations are strictly for the first deployment.
export function workerMetadata(profile,initial=true) {
  return {
    main_module:'relay.mjs',compatibility_date:'2026-06-01',
    bindings:[
      {name:'RELAY',type:'durable_object_namespace',class_name:'WebhookRelay'},
      {name:'WEBHOOK_HOST',type:'plain_text',text:new URL(profile.url).hostname},
      {name:'RELAY_KEY_HASH',type:'plain_text',text:hash(profile.key)},
      {name:'VERIFY_HASH',type:'plain_text',text:hash(profile.verifyToken)}
    ],
    ...(initial?{migrations:{new_tag:'v1',new_sqlite_classes:['WebhookRelay']}}:{}),
    observability:{enabled:false},logpush:false
  };
}
if(import.meta.main) {
  try {
    const [command,arg]=process.argv.slice(2);
    if(command==='select-company' && arg==='https://uck-whatsapp-webhook.uckinfo.workers.dev/webhook') {
      const previous=readProfile();
      if(!previous?.pending || previous.verified || previous.paused)throw Error('Only a pending profile can be moved');
      if(previous.url!==arg) {
        const next={url:arg,key:randomBytes(32).toString('hex'),verifyToken:randomBytes(32).toString('hex')};
        const sealed=protect(JSON.stringify(next));
        if(protect(sealed,true).toString('utf8')!==JSON.stringify(next))throw Error('Profile verification failed');
        mark(join(profileDir,'relay.dpapi'),true,sealed);
      }
      console.log('Company profile ready, not yet activated.');
    } else if(command==='prepare') {
      const result=prepareProfile(arg);
      console.log(result.pending?'Local preparation complete. No network connection.':'Existing active profile preserved.');
    } else {
      const profile=readProfile();
      if(!profile)throw Error('No profile');
      if(command==='manifest')console.log(JSON.stringify(workerMetadata(profile,arg!=='update')));
      else if(command==='activate' && arg===profile.url) {
        profile.setActive(true); console.log('Fixed mode selected for next local server start.');
      } else if(command==='deactivate') {
        profile.setActive(false);console.log('Offline preparation selected for next local server start.');
      } else if(command==='status')console.log(JSON.stringify({worker:name,prepared:true,pending:profile.pending,paused:profile.paused,verified:profile.verified}));
      else throw Error('Invalid action');
    }
  } catch { console.error('Local profile action failed. Check the Windows account, callback address and command.');process.exitCode=1; }
}
