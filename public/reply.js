'use strict';
const $ = id => document.getElementById(id);
const inactive = new Set(['expired', 'error', 'stopped']);
let current, editing = false, busy = false, sequence = 0;
const phoneFields = ['recipient', 'recipient2', 'recipient3', 'recipient4', 'recipient5'].map($);
const summary = $('summary').textContent;
const autoHint = $('modeHint').textContent;
const chatHint = '每人独立对话，不限轮数，保留最近 12 轮上下文。';
const labels = {
  starting: '隧道启动中', ready: '等待 Hello', received: '收到 Hello',
  accepted: 'Meta 已接受发送请求', delivered: '已送达手机', read: '已读',
  failed: '发送失败', stopped: '已停止', expired: '已到期', error: '连接异常',
};
const fixedLabels = {
  connecting:'固定 Webhook 正在连接', online:'固定 Webhook 已连接',
  reconnecting:'网络中断，固定 Webhook 正在重连', stopped:'固定 Webhook 已暂停'
};
const stopped = data => !data || inactive.has(data.state) ||
  (data.fixed ? data.connection === 'stopped' : !!data.tunnelError);
function error(message, form = false) {
  for (const id of ['error','formError']) {
    const visible = !!message && id === (form ? 'formError' : 'error');
    $(id).textContent = visible ? message : '';
    $(id).hidden = !visible;
  }
}
function clearNumberError() {
  $('numberError').textContent = '';
  $('numberError').hidden = true;
  for (const field of phoneFields) field.removeAttribute('aria-invalid');
}
function collectPhones(chat) {
  const recipients = [];
  const fields = chat ? phoneFields : phoneFields.slice(0,1);
  for (const [index,field] of fields.entries()) {
    const raw = field.value.trim();
    if (index && !raw) continue;
    const digits = raw.replace(/[ ()-]/g,'').replace(/^\+/,'');
    let problem;
    if (!/^[1-9]\d{6,14}$/.test(digits)) problem = '请填写含国家码的完整号码，共 7 至 15 位数字，首位不能为 0。';
    else if (digits === '15556678471') problem = '请填写接收消息的手机号码，不能使用 Meta 发信测试号。';
    else if (recipients.includes(digits)) problem = '此号码已填写，请使用不同的测试号码。';
    if (problem) {
      $('numberError').textContent = '号码 ' + (index+1) + ' 有误。' + problem;
      $('numberError').hidden = false;
      field.setAttribute('aria-invalid','true');
      field.focus();
      return null;
    }
    recipients.push(digits);
  }
  return recipients;
}
function badge(id, title, ok, bad = false) {
  if ($(id).textContent !== title) $(id).textContent = title;
  $(id).className = 'badge' + (ok ? ' good' : bad ? ' bad' : '');
}
const activeMode = data => data.chat ? (data.autoEnroll === true ? 'auto' : 'chat') : 'hello';
const canRemember = data => data?.rememberSupported === true && data.fixed === true &&
  data.verified === true && !data.pending && !!data.url && !stopped(data);
function displayMode() {
  const selected = $('mode').value;
  const auto = selected === 'auto';
  const ai = auto || selected === 'chat';
  const blocked = busy || !current?.url || stopped(current) || current.state === 'received';
  $('numberFields').hidden = auto;
  $('numberFields').disabled = blocked || auto;
  $('extraRecipients').hidden = selected !== 'chat';
  phoneFields.forEach((field,i) => { field.disabled = blocked || auto || (!ai && i>0); });
  $('numberHint').textContent = '请填写国家码，例如 +6012XXXXXXX。' + (ai ? '最多 5 个不同号码。' : '仅限 1 个号码。');
  $('aiCost').hidden = !ai;
  const offerStorage = auto && canRemember(current);
  $('rememberOption').hidden = !offerStorage;
  $('rememberMeta').disabled = blocked || !offerStorage;
  if (!offerStorage) $('rememberMeta').checked = false;
  $('resetNotice').hidden = !editing;
  $('resetNotice').textContent = '重新启用将清空所有号码的上下文和回复计数。' +
    (editing && current?.metaSaved && !$('rememberMeta').checked ? '本次启用后会删除已保存的 Meta 凭据，重启后需重新填写。' : '');
  $('modeHint').textContent = ai ?
    (auto ? autoHint : '只回复下方指定号码的私聊文字。') + chatHint :
    '仅回复一次 Hello，不调用 OpenAI 或 AutoCount。';
  $('missingKey').hidden = !ai || !!current?.openaiConfigured;
  $('configure').disabled = !!blocked || (ai && !current?.openaiConfigured);
  $('configure').textContent = auto ? '启用自动接待' : ai ? '启用指定号码对话' : '启用一次自动回复';
  const mode = current?.configured && !editing ? activeMode(current) : selected;
  $('testSender').textContent = mode === 'auto' ? '在 Meta 已验证的号码' : '第 2 步指定的 WhatsApp 号码';
  $('helloExample').hidden = mode !== 'hello';
  $('chatExample').hidden = mode === 'hello';
  $('summary').textContent = mode !== 'hello' ? summary : '向指定的一个号码回复一次 Hello，不调用 OpenAI 或 AutoCount。';
}
const toolNames = {list_categories:'商品分类', read_catalogue:'商品目录', get_products:'商品与库存'};
const count = n => Number.isSafeInteger(n) && n>=0 ? n : 0;
const codeHint = n => Number.isSafeInteger(n) && n>0 ? ' Meta 错误码 ' + n : '';
// Display only known categories. Never echo a provider message or a tool payload.
const reasonHints = {
  tls:'无法建立 TLS 安全连接，请检查本机时间和证书配置。',
  network:'无法正常连接 OpenAI，请检查本机网络。',
  auth:'OpenAI 身份验证失败，请核对本机配置的 API Key。',
  permission:'无法访问 OpenAI 资源，请核对项目、Agent 和访问权限。',
  quota:'OpenAI 返回用量或账单限制，请检查项目限额和可用额度。',
  rate_limit:'OpenAI 请求过于频繁，请稍后再试。',
  service:'OpenAI 服务暂时无法处理请求，请稍后再试。',
  route:'未能将本次查询转交给 Sales Agent，请核对转交设置。',
  format:'回复未通过格式检查，无法发给客户。',
  catalogue:'未能取得有效商品数据，请检查 AutoCount 只读查询。',
  request:'OpenAI 未接受本次请求，请检查请求参数和工具定义。',
  unknown:'本轮对话未能完成，暂时无法确定原因。'
};
const deliveryHints = {
  accepted:'Meta 已接受错误提示，尚未确认送达。',
  delivered:'错误提示已送达手机。',
  read:'错误提示已读。',
  failed:'错误提示发送失败。'
};
function failureHint({error,stage,reason,code}) {
  if (code === 131030 && error !== 'openai') return '此号码未在 Meta 的测试收件名单中。';
  if (error !== 'openai') return Object.hasOwn(failures,error) ? failures[error] : '请核对测试号码、Meta 凭据及本机连接。';
  const agent = stage === 'general' ? 'General Agent · ' : stage === 'sales' ? 'Sales Agent · ' : '';
  return agent + (Object.hasOwn(reasonHints, reason) ? reasonHints[reason] : reasonHints.unknown);
}
function deliveryHint({error,fallbackDelivery}) {
  return error === 'openai' && Object.hasOwn(deliveryHints, fallbackDelivery) ? deliveryHints[fallbackDelivery] : '';
}
function participantRow(p, index, chat, auto) {
  const row = document.createElement('li');
  const line = document.createElement('div');
  line.className = 'line';
  const number = document.createElement('strong');
  const last4 = /^\d{4}$/.test(p.last4) ? p.last4 : '----';
  number.textContent = (index+1) + ' · 尾号 ' + last4;
  const rounds = document.createElement('span');
  rounds.textContent = count(p.replies) + ' 轮';
  const status = document.createElement('span');
  const blocked = auto && (p.blocked === true || p.code === 131030);
  const failed = blocked || p.state === 'failed' || !!p.error;
  status.textContent = blocked ? '已暂停该号码' : p.error === 'openai' ? '对话处理失败' :
    chat && p.state === 'ready' ? '等待消息' :
    chat && p.state === 'received' ? '正在处理' :
    p.state === 'accepted' ? 'Meta 已接受' :
    Object.hasOwn(labels,p.state) ? labels[p.state] : '等待更新';
  status.className = 'badge' + (failed ? ' bad' : ['read','delivered'].includes(p.state) ? ' good' : '');
  line.append(number, rounds, status);
  row.append(line);
  const agent = ['General Agent','Sales Agent'].includes(p.lastAgent) ? p.lastAgent : '';
  const tools = Object.keys(toolNames).filter(name => Array.isArray(p.lastTools) && p.lastTools.includes(name));
  if (chat && (agent || tools.length)) {
    const details = document.createElement('p');
    details.textContent = [agent, ...tools.map(name=>toolNames[name])].filter(Boolean).join(' · ');
    row.append(details);
  }
  if (failed) {
    const failure = document.createElement('p');
    failure.className = 'issue';
    const delivery = deliveryHint(p);
    failure.textContent = failureHint(p) + (delivery ? '' : codeHint(p.code));
    row.append(failure);
    if (delivery) {
      const receipt = document.createElement('p');
      if (p.fallbackDelivery === 'failed') receipt.className = 'issue';
      receipt.textContent = delivery + codeHint(p.code);
      row.append(receipt);
    }
    if (blocked) {
      const hint = document.createElement('p');
      hint.textContent = '暂不为此号码调用 AI。请先在 Meta 测试收件名单中验证该号码，再点击「重新设置」并启用自动接待。';
      row.append(hint);
    }
  }
  return row;
}
function drawParticipants(data) {
  const auto = data?.configured && activeMode(data) === 'auto';
  const users = !data?.configured ? [] : Array.isArray(data.participants) ? data.participants : [data];
  const label = auto ? '自动接待' : '指定测试号码';
  $('phone').textContent = !data?.configured ? '' : data.chat ? label + ' · ' + users.length + ' 人' : '单次 Hello';
  $('totalReplies').textContent = data?.configured ? 'Meta 已接受共 ' + count(data.replies) + ' 轮回复' : '';
  $('activeMode').textContent = data?.configured && data.chat ?
    (auto ? autoHint : '') + chatHint + '调用 AI 会使用 OpenAI 额度。回复轮数包括 Meta 已接受的错误提示。' : '';
  $('waitingFirst').hidden = !auto || users.length > 0;
  const rows = users.map((p,i)=>participantRow(p,i,data.chat,auto));
  const list = $('participants');
  if (rows.length !== list.children.length || rows.some((row,i)=>!row.isEqualNode(list.children[i]))) {
    list.replaceChildren(...rows);
  }
}
function offlineView({lastCheck:check}) {
  $('title').textContent = 'WhatsApp 固定 Webhook';
  $('summary').textContent = '本机准备模式 · 未部署到 Cloudflare，未连接 Meta';
  $('tunnel').textContent = '本机已准备好';
  $('expiry').textContent = '';
  $('connectionHint').textContent = '固定网址尚未启用。确认免费方案并完成部署后，才能在 Meta 验证回调。';
  $('replyHint').hidden = true;
  $('start').hidden = $('stop').hidden = true;
  $('sessionHint').textContent = '本机测试结果仅用于检查程序。此时 WhatsApp 不会收到真实回复。';
  $('runCheck').disabled = busy;
  $('runCheck').textContent = busy ? '正在模拟断线…' : check ? '重新测试' : '运行本机测试';
  badge('checkBadge',busy ? '测试中' : check ? (check.pass ? '本机测试通过' : '测试失败') : '尚未测试',
    !busy && !!check?.pass,!busy && !!check && !check.pass);
  $('testResult').textContent = busy ? '正在验证回调并等待自动重连…' : !check ? '' :
    check.pass ? '模拟断线后 ' + (check.elapsed/1000).toFixed(2) + ' 秒恢复，网址未变，只模拟回复了 1 次。' :
    '本机测试未通过。请检查本机服务后重试。';
}
function draw(data) {
  const {state, configured, verified, expiresAt, fixed, connection} = data;
  const tunnelError = !fixed && !!data.tunnelError;
  const off = stopped(data);
  const active = !off && !!data.url;
  const online = active && (!fixed || connection === 'online');
  if ((off && !stopped(current)) || current?.url !== data.url || current?.verifyToken !== data.verifyToken ||
      (!!current?.configured && !configured) || current?.fixed !== fixed) {
    clearNumberError();
    $('copied').textContent = '';
    const mode = current?.configured ? activeMode(current) : $('mode').value;
    $('config').reset();
    $('mode').value = mode;
    editing = false;
  }
  current = data;
  drawParticipants(data);
  badge('openai', data.openaiConfigured ? 'OpenAI 密钥已配置' : 'OpenAI 密钥未配置', data.openaiConfigured);
  $('offlineTest').hidden = !data.pending;
  $('liveControls').hidden = $('liveHelp').hidden = !!data.pending;
  if (data.pending) {
    displayMode();
    return offlineView(data);
  }
  $('title').textContent = 'WhatsApp 手机实测';
  $('tunnel').textContent = fixed ?
    (state === 'error' ? '固定 Webhook 连接异常' : off ? fixedLabels.stopped : fixedLabels[connection] || fixedLabels.connecting) :
    tunnelError ? '临时隧道不可用' : off ? labels[state] : active ? '临时 HTTPS 隧道已开启' : '正在启动临时隧道';
  $('expiry').textContent = !fixed && expiresAt && active ? '剩余 ' + Math.max(0, Math.ceil((expiresAt - Date.now()) / 60000)) + ' 分钟' : '';
  $('connectionHint').textContent = fixed ?
    (off ? '点击「恢复连接」后，本机会在后台启动时自动连接。暂停期间无法接收消息。' :
      '后台启动时自动连接，断网后自动重连。请保持电脑开机、联网并避免休眠。') :
    '通过 Cloudflare 临时公开 Webhook 60 分钟。重启临时隧道后需更新 Meta 回调。';
  $('replyHint').hidden = !fixed;
  $('replyHint').className = data.restoreFailed ? 'issue' : '';
  $('replyHint').textContent = !fixed ? '' :
    data.restoreFailed ? '未能恢复自动接待。请确认使用原来的 Windows 账户，并在第 2 步重新设置。' :
    data.metaSaved ? 'Meta 凭据已加密保存。用当前 Windows 账户重启后台会自动恢复接待。点击「暂停连接」会删除已保存的凭据。' :
    configured ? '短暂断网会保留本次设置。暂停连接或重启后台后，请在第 2 步重新填写 Meta 凭据并启用回复。' :
    '连接后请在第 2 步设置自动回复。';
  $('callbackHint').textContent = fixed ?
    '固定网址和 Verify token 保持不变。已在 Meta 验证并订阅后，重连或重启无需重复设置。' :
    '请使用本次临时隧道的网址和验证字符串。';
  $('sessionHint').textContent = fixed ?
    '关闭此页不会停止连接。点击「暂停连接」将清除本机自动回复凭据，并暂停自动连接，直到你手动恢复。' :
    '关闭此页不会停止隧道。结束测试时，请在 Meta 移除本次临时回调，然后停止隧道。';
  $('start').textContent = fixed ? '恢复连接' : '启动临时隧道';
  $('stop').textContent = fixed ? '暂停连接' : '停止隧道';
  $('start').hidden = !off;
  $('stop').hidden = off;
  $('start').disabled = $('stop').disabled = busy;
  $('url').value = active ? data.url : '';
  $('url').placeholder = fixed ? '等待固定连接启动' : '等待临时隧道启动';
  $('verifyToken').placeholder = active && data.verifyToken ? '••••••••  仅可复制' : '等待验证字符串';
  $('copyUrl').disabled = !$('url').value;
  $('copyToken').disabled = !active || !data.verifyToken;
  badge('verified', verified && (fixed || active) ? '回调已验证' : fixed ? '尚未收到验证' : '待验证', verified && (fixed || active));
  const chatting = !!data.chat;
  const usedHello = configured && !chatting && ['accepted','delivered','read','failed'].includes(state);
  const phoneLabel = usedHello ? '单次回复已结束' : data.autoEnroll ? '已启用自动接待' :
    chatting ? '已启用指定号码' : '已设置单次回复';
  badge('configured', active && configured ? phoneLabel : '未启用回复', active && configured && !usedHello);
  const showForm = !configured || editing || !active;
  $('config').hidden = !showForm;
  $('armed').hidden = showForm;
  $('cancel').hidden = !editing;
  for (const id of ['appSecret','token','rearm','cancel']) {
    $(id).disabled = busy || !active || state === 'received';
  }
  $('mode').disabled = busy || state === 'received';
  displayMode();
  let status = labels[state] || '准备中';
  if (chatting && state === 'received') status = '正在处理消息';
  let next = '';
  if (fixed && !online) {
    status = off ? '连接已暂停' : '等待固定连接';
    next = off ? '请先恢复连接，再设置自动回复。' :
      (configured ? '本次回复设置仍在，连接恢复后再测试。' : '请等待连接恢复，并在第 2 步启用回复。');
  } else if (state === 'ready') {
    if (!verified && !fixed) status = '待验证回调';
    else if (!configured) { status = '未启用回复'; next = '请在第 2 步选择模式并启用回复。'; }
    else if (!verified) { status = '待核对回调'; next = '请在 Meta 核对回调网址和 messages 订阅。'; }
    else if (chatting) { status = '等待消息'; next = '收到私聊后，可在第 2 步查看各号码的回复状态。'; }
    else next = '请用已设置的号码发送 Hello。';
  } else if (state === 'failed' || data.error === 'openai') {
    status = data.error === 'openai' ? '对话处理失败' : '处理未完成';
    next = failureHint(data) + deliveryHint(data);
  } else if (state === 'accepted') {
    next = '请查看手机上的 WhatsApp，等待送达回执。';
  }
  if (usedHello && online) next += ' 本次单条回复已结束。如需继续，请重新设置。';
  let needsAttention = !!tunnelError || ['error','failed'].includes(state) || data.error === 'openai';
  if (chatting && configured && online && data.participants?.length>1 && state !== 'ready') {
    const processing = data.participants.filter(p=>p.state === 'received').length;
    const failed = data.participants.filter(p=>p.state === 'failed' || p.error).length;
    status = [processing && processing + ' 人处理中', failed && failed + ' 人需要检查'].filter(Boolean).join(' · ') || '对话已启用';
    needsAttention = failed > 0;
    next = data.error === 'openai' ? '最近一次对话处理失败。' + failureHint(data) + deliveryHint(data) + codeHint(data.code)
      : '请在第 2 步查看每个号码的回复状态。';
  } else next += codeHint(data.code);
  if (tunnelError || state === 'error') next = fixed ? '请检查本机网络并恢复固定连接。' : '请重新启动隧道，并在 Meta 重新配置回调。';
  if (fixed && state === 'error') status = '连接异常';
  if (tunnelError) status = '隧道异常';
  badge('state', status, !needsAttention && online && ['delivered','read'].includes(state), needsAttention);
  $('next').textContent = next;
}
const failures = {
  input:'请检查 App Secret 和 WhatsApp Access Token 是否正确。',
  storage:'无法更新本机加密凭据。请检查 Windows 账户及文件权限，重新填入凭据后再试。',
  recipients:'请填写 1 至 5 个不同的手机号码，含国家码，不可使用 Meta 发信测试号。',
  mode:'请选择自动接待、指定测试号码或 Hello 单次回复。',
  invoice_disabled:'当前仅支持只读查询，已停用开单。请重新选择测试模式。',
  busy:'正在处理上一次请求，请稍后再试。', offline:'请先启动 Webhook 连接。',
  openai_key:'本机未配置 OpenAI API Key。请检查本机配置，或选择 Hello 模式。',
  sdk:'商品查询不可用，请检查 AutoCount 只读连接。',
  chat:'未能生成对话回复，请检查本机服务。', openai:reasonHints.unknown,
  provider:'Meta 发送失败，请核对已验证号码和令牌有效期。'
};
async function request(action = '', body = {}) {
  if (busy) return;
  const id = ++sequence;
  const options = { cache:'no-store', redirect:'error' };
  if (action) {
    busy = true;
    error('');
    options.method = 'POST';
    options.headers = {'content-type':'application/json','x-uck-local':'1'};
    options.body = JSON.stringify(body);
    if (current) draw(current);
  }
  try {
    const res = await fetch('/local/reply' + (action ? '/' + action : ''), options);
    const result = await res.json();
    if (sequence !== id) return;
    if (!res.ok || !result.state) {
      error(Object.hasOwn(failures,result.error) ? failures[result.error] : '操作未完成，请确认本机服务状态。',
        action === 'configure');
      return;
    }
    if (action) {
      editing = false;
      if (action === 'configure') $('config').reset();
    }
    if (current === null) error('');
    draw(result);
  } catch {
    if (id !== sequence) return;
    current = null;
    editing = false;
    $('tunnel').textContent = '本机服务连接中断';
    $('connectionHint').textContent = '正在重新检查本机服务。';
    $('replyHint').hidden = $('armed').hidden = $('cancel').hidden = true;
    $('expiry').textContent = $('copied').textContent = $('next').textContent = '';
    $('config').reset();
    clearNumberError();
    drawParticipants(null);
    $('config').hidden = false;
    displayMode();
    for (const name of ['mode','appSecret','token','configure','start','stop','copyUrl','copyToken','runCheck']) $(name).disabled = true;
    $('url').value = '';
    $('verifyToken').placeholder = '等待验证字符串';
    for (const name of ['openai','verified','configured']) badge(name, '状态未知', false);
    badge('state', '暂时无法获取状态', false, true);
    error('无法连接本机服务，请确认应用仍在运行。');
  } finally {
    if (action) {
      busy = false;
      if (current) draw(current);
    }
  }
}
async function copy(id) {
  const text = id === 'url' ? $('url').value : current?.verifyToken;
  if (!text || stopped(current)) return;
  try {
    await navigator.clipboard.writeText(text);
    $('copied').textContent = id === 'url' ? '已复制 Callback URL' : '已复制 Verify token，请粘贴到 Meta。';
  } catch {
    if (id === 'verifyToken') {
      $('copied').textContent = '复制失败，请允许本机页面使用剪贴板后重试。';
      return;
    }
    $(id).focus();
    $(id).select();
    $('copied').textContent = '请手动复制所选内容。';
  }
}
$('copyUrl').onclick = () => copy('url');
$('copyToken').onclick = () => copy('verifyToken');
$('start').onclick = () => request('start');
$('runCheck').onclick = () => request('check');
$('stop').onclick = () => request('stop');
$('rememberMeta').onchange = displayMode;
$('mode').onchange = () => {
  clearNumberError();
  error('');
  displayMode();
};
for (const field of phoneFields) field.oninput = clearNumberError;
$('rearm').onclick = () => { if (current) {
  editing = true;
  $('mode').value = activeMode(current);
  draw(current);
  $('mode').focus();
} };
$('cancel').onclick = () => { if (current) {
  editing = false;
  $('config').reset();
  clearNumberError();
  error('');
  draw(current);
} };
$('config').onsubmit = event => {
  event.preventDefault();
  if (busy || $('configure').disabled) return;
  clearNumberError();
  error('');
  const mode = $('mode').value;
  if (!['auto','chat','hello'].includes(mode)) return error(failures.mode,true);
  const recipients = mode === 'auto' ? undefined : collectPhones(mode === 'chat');
  if (recipients === null) return;
  const appSecret = $('appSecret').value.trim(), token = $('token').value.trim();
  if (!/^[a-f0-9]{32}$/i.test(appSecret)) {
    error('请在本机填写 App settings → Basic 中的 32 位 App Secret。',true);
    $('appSecret').focus();
    return;
  }
  if (!/^[a-zA-Z0-9._~+/=-]{25,4096}$/.test(token)) {
    error('请在本机填写完整、有效的 WhatsApp Access Token。',true);
    $('token').focus();
    return;
  }
  $('appSecret').value = $('token').value = '';
  const target = mode === 'auto' ? {mode:'chat',autoEnroll:true} :
    mode === 'chat' ? {mode,recipients} : {recipient:recipients[0]};
  if (target.autoEnroll && canRemember(current) && $('rememberMeta').checked) target.rememberMeta = true;
  request('configure', {...target,appSecret,token});
};
window.addEventListener('pagehide', () => { $('config').reset(); clearNumberError(); });
request();
setInterval(() => request(), 4000);
