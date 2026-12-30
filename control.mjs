import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { request } from 'node:http';
import { createInterface } from 'node:readline/promises';
import { port } from './server.mjs';

const hostname = '127.0.0.1';
const origin = 'http://' + hostname + ':' + port;
function local(stop = false, checkRoster = false, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path:stop?'/local/stop':checkRoster?'/local/reply':'/local/status',
      method:stop?'POST':'GET', agent:false,
      headers:stop?{Origin:origin,'X-UCK-Local':'1','Content-Type':'application/json'}:{}
    }, res => {
      const chunks = [];
      res.on('data', b => chunks.push(b));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          if (checkRoster) {
            if (res.statusCode!==200 || typeof data.configured!=='boolean' || typeof data.state!=='string') throw Error();
            const {metaStorageVersion,configured,state,participants} = data;
            resolve({metaStorageVersion,configured,state,participants:participants?.map(p=>({state:p.state}))});
            return;
          }
          if (res.statusCode !== 200 || (stop ? !data.stopped : data.service !== 'uck-whatsapp-local-v1')) throw Error();
          resolve(true);
        } catch { reject(Error('Port 8787 belongs to another service. No action taken.')); }
      });
    });
    req.on('error', e => { if (!stop && e.code === 'ECONNREFUSED') resolve(false); else reject(e); });
    req.setTimeout(timeoutMs, () => req.destroy(Error('No local response.')));
    req.end(stop ? '{}' : undefined);
  });
}
async function confirmUpgrade() {
  // Only the person starting the interactive Windows launcher can discard credentials.
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt=createInterface({input:process.stdin,output:process.stdout});
  try {
    console.log('更新会清空本机对话、计数和临时 Meta 凭据，保留 OpenAI 密钥和固定 Webhook。');
    console.log('请备好 App Secret 及 WhatsApp Access Token。更新后在本机第 2 步可选择加密保存，重启时自动恢复接待。');
    const choice=await prompt.question('现在重启并更新？输入 Y 确认，直接回车保留原连接 [y/N] ');
    return choice.trim().toLowerCase()==='y';
  } finally {prompt.close();}
}
// A login launch must never replace an existing server. Check again just before
// a manual replacement, including when the previous server was initially idle.
export async function shouldRefresh(manual, read, confirm) {
  if (!manual) return false;
  const current = s => Number.isInteger(s.metaStorageVersion) && s.metaStorageVersion >= 1;
  const busy = s => s.state === 'received' || s.participants?.some(p => p.state === 'received');
  const idle = s => !s.configured && s.state === 'ready';
  const before = await read();
  if (!before) throw Error('本机后台状态已改变，请重新启动检查。');
  if (current(before)) return false;
  if (busy(before) || (!before.configured && !idle(before)))
    throw Error('旧版后台正在处理消息或未就绪，已保留原连接。请在空闲时重试。');
  if (before.configured && !await confirm()) throw Error('已取消更新，保留原连接。');
  const latest = await read();
  if (!latest || current(latest) || busy(latest) || latest.configured !== before.configured ||
      (!latest.configured && !idle(latest)))
    throw Error('后台状态已改变，未执行更新。请重新检查。');
  return true;
}

if (import.meta.main) try {
  const action = process.argv[2];
  let up = await local();
  if (action === 'start') {
    if (up && await shouldRefresh(process.argv.includes('--refresh'), () => local(false,true), confirmUpgrade)) {
      await local(true);
      for(let i=0;i<40 && up;i++){await wait(125);up=await local();}
      if(up)throw Error('The previous version is still running. Please try again.');
    }
    if (!up) {
      const args=[fileURLToPath(new URL('server.mjs',import.meta.url))];
      // Trust certificates from the Windows store as well as Node's bundled roots.
      if (process.platform==='win32' && process.allowedNodeEnvironmentFlags.has('--use-system-ca')) {
        args.unshift('--use-system-ca');
      }
      const child = spawn(process.execPath,args,{
        detached:true, windowsHide:true, stdio:'ignore', cwd:fileURLToPath(new URL('.',import.meta.url))
      });
      child.unref();
      // The fixed profile and optional saved credentials each need a DPAPI call
      // (up to 15s each). The second call can block the first HTTP response.
      for (let i=0; !up && i<320; i++) { await wait(125); up=await local(false,false,20000); }
      if (!up) throw Error('Could not start. Run node server.mjs to diagnose.');
    }
    console.log('Running on ' + origin + '/');
  } else if (action === 'stop') {
    if (up) await local(true);
    console.log('Stopped.');
  } else if (action === 'status') {
    console.log(up?'Running on ' + origin + '/':'Stopped.');
  } else throw Error('Expected start, stop or status.');
} catch (err) {
  console.error(err.message);
  process.exitCode=1;
}
