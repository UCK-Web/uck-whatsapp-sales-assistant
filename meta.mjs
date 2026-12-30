// The sender ID and Graph API version are those of the user's Meta test console.
// No hostname, path, credential or recipient is taken from a webhook URL.
export const PHONE_ID = '1500570096480099';
export const API = 'https://graph.facebook.com/v25.0/' + PHONE_ID + '/messages';

export function phoneDigits(value) {
  if (typeof value !== 'string') return '';
  const formatted = value.trim().replace(/[ ()-]/g, '').replace(/^\+/, '');
  return /^[1-9][0-9]{6,14}$/.test(formatted) ? formatted : '';
}

export function validToken(v) {
  return typeof v === 'string' && /^[a-zA-Z0-9._~+/=-]{25,4096}$/.test(v);
}

export function validText(text) {
  return typeof text === 'string' && text.length <= 4096 && text.trim().length > 0;
}

export async function sendText({token, recipient, text}, transport = fetch) {
  const to = phoneDigits(recipient);
  if (!to || !validToken(token) || !validText(text)) {
    return {accepted:false, error:'input'};
  }
  const body = JSON.stringify({
    messaging_product:'whatsapp', recipient_type:'individual', to, type:'text',
    text:{ preview_url:false, body:text }
  });
  try {
    const res = await transport(API, {
      method:'POST', redirect:'error',
      headers:{'Content-Type':'application/json', Authorization:'Bearer ' + token},
      body
    });
    const info = await res.json();
    const id = info?.messages?.[0]?.id;
    if (res.ok && typeof id === 'string' && id.length) return {accepted:true, id};
    // Never send provider errors, headers, or request data back to the browser.
    const code = info?.error?.code;
    return {accepted:false, error:'provider', ...(Number.isSafeInteger(code) ? {code} : {})};
  } catch {
    return {accepted:false, error:'unknown'};
  }
}
