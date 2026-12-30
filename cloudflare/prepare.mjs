// Stage just the Worker sources and non-secret binding metadata under .tools.
import {readProfile, workerMetadata} from '../fixed-config.mjs';
import {mkdirSync,copyFileSync,writeFileSync} from 'node:fs';
const target=new URL('../.tools/cf-cli/site/',import.meta.url);
const profile=readProfile();
if (profile?.url!=='https://uck-whatsapp-webhook.uckinfo.workers.dev/webhook')throw Error('Wrong Worker target');
const config=Object.fromEntries(workerMetadata(profile).bindings.filter(b=>b.type==='plain_text').map(b=>[b.name,b.text]));
const data=JSON.stringify(config);
if(data.includes(profile.key)||data.includes(profile.verifyToken)) throw Error('Private value in bindings');
mkdirSync(target,{recursive:true});
for (const name of ['cloudflare.config.ts','worker.mjs','relay.mjs','vite.config.ts','package.json']) {
  copyFileSync(new URL(name,import.meta.url),new URL(name,target));
}
writeFileSync(new URL('public-bindings.json',target),data);
console.log('Staged Worker and hashed bindings only.');
