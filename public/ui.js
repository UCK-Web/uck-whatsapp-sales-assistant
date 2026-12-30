'use strict';
const $ = id => document.getElementById(id);
const ids = ['verify','receipt','invalid'];
let busy = false;
function update() {
  $('count').textContent = $('msg').value.length + ' / 1000';
  $('submit').disabled = busy || !$('msg').value.trim();
  $('run').disabled = busy;
  $('clear').disabled = busy || $('detail').hidden;
}
function online(up) {
  $('health').className = up ? 'online good' : 'online bad';
  $('healthText').textContent = up ? '本机服务正常' : '连接中断';
}
async function ping() {
  try {
    const response = await fetch('/local/status');
    online(response.ok && (await response.json()).mode === 'loopback');
  } catch { online(false); }
}
async function runTest(kind, text) {
  const res = await fetch('/local/run', { method:'POST',
    headers:{'content-type':'application/json', 'x-uck-local':'1'},
    body:JSON.stringify({kind,text}) });
  if (!res.ok) throw Error('local_test');
  return res.json();
}
function showDetails(list) {
  $('detail').hidden = false;
  $('raw').textContent = JSON.stringify(list, null, 2);
}
async function perform(task) {
  if (busy) return;
  busy = true;
  update();
  $('error').hidden = true;
  try { await task(); online(true); }
  catch {
    await ping();
    $('error').textContent = '未取得测试结果。请确认本机服务已启动，刷新页面后再试。';
    $('error').hidden = false;
    ids.forEach(id => { if ($(id).textContent === '检查中') $(id).textContent = '未完成'; });
  } finally { busy = false; update(); }
}
$('msg').addEventListener('input',update);
for (const button of document.querySelectorAll('[data-text]')) {
  button.onclick = () => { $('msg').value = button.dataset.text; update(); $('msg').focus(); };
}
$('form').onsubmit = e => {
  e.preventDefault();
  const text = $('msg').value;
  if (!text.trim()) return;
  perform(async () => {
    $('result').hidden = true;
    $('empty').hidden = false;
    const item = await runTest('text', text);
    $('empty').hidden = true;
    $('result').hidden = false;
    $('resultTitle').textContent = item.pass ? '已收到 1 条文字消息' : '接收检查未通过';
    $('time').textContent = new Date().toLocaleTimeString('en-GB');
    $('http').textContent = 'HTTP ' + item.status + (item.pass ? ' · 签名有效' : '');
    $('echo').textContent = item.response.texts?.[0] ?? '未收到文字';
    showDetails(item);
  });
};
$('run').onclick = () => perform(async () => {
  for (const id of ids) { $(id).textContent = '检查中'; $(id).className='badge'; }
  const items = await Promise.all(ids.map(id => runTest(id)));
  for (const item of items) {
    const badge = $(item.kind);
    badge.textContent = (item.pass ? '通过 ' : '异常 ') + item.status;
    badge.className = 'badge ' + (item.pass ? 'good' : 'bad');
  }
  showDetails(items);
});
$('clear').onclick = () => {
  $('msg').value = '';
  $('result').hidden = true;
  $('echo').textContent = '';
  $('raw').textContent = '';
  $('empty').hidden = false;
  $('error').hidden = $('detail').hidden = true;
  $('detail').open = false;
  for (const id of ids) { $(id).textContent = '未运行'; $(id).className='badge'; }
  update();
};
update();
ping();
window.addEventListener('pageshow',ping);
window.addEventListener('focus',ping);
setInterval(ping, 15000);
