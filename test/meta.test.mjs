import test from 'node:test';
import assert from 'node:assert/strict';
import { sendText, phoneDigits, PHONE_ID } from '../meta.mjs';

const token = 'fake-testing-token-never-sent-' + '0'.repeat(12);
const input = {token, recipient:'+1 (555) 010-0002', text:'Hello · 本机发出'};
test('WhatsApp posts plain text only to the fixed Meta test sender, accepting only a message ID', async () => {
  let calls = 0;
  const result = await sendText(input, async (url, options) => {
    calls++;
    assert.equal(url,'https://graph.facebook.com/v25.0/' + PHONE_ID + '/messages');
    assert.equal(options.redirect,'error');
    assert.equal(options.method,'POST');
    assert.equal(options.headers.Authorization,'Bearer ' + token);
    assert.deepEqual(JSON.parse(options.body), {
      messaging_product:'whatsapp', recipient_type:'individual', type:'text',
      to:'15550100002', text:{preview_url:false,body:input.text}
    });
    return Response.json({messages:[{id:'wamid.test'}]});
  });
  assert.deepEqual(result,{accepted:true,id:'wamid.test'});
  assert.equal(calls,1);
});
test('do not claim success when Meta response lacks a message ID; redact provider details',async () => {
  const reject = await sendText(input, async () =>
    Response.json({error:{code:190,message:token}},{status:400}));
  assert.deepEqual(reject,{accepted:false,error:'provider',code:190});
  assert.equal((await sendText(input,async()=>Response.json({}))).accepted,false);
  assert.deepEqual(await sendText(input,async()=>{throw Error(token)}),{accepted:false,error:'unknown'});
});
test('reject invalid recipient, missing token or empty text before contacting Meta', async () => {
  assert.equal(phoneDigits('0123456789'),'');
  let calls = 0;
  for (const prop of [{recipient:'123x4567'},{recipient:'0123456789'},{token:''},{text:' '}]) {
    const result = await sendText({...input,...prop},async()=>{calls++});
    assert.equal(result.error,'input');
  }
  assert.equal(calls,0);
});
