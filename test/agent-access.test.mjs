import test from 'node:test';
import assert from 'node:assert/strict';
import {GENERAL_AGENT_ID, SALES_AGENT_ID} from '../openai-client.mjs';
import {checkAgentAccess} from '../agent-access.mjs';

const placeholder = 'offline-test-placeholder';
const paths = [GENERAL_AGENT_ID, SALES_AGENT_ID].map(id => 'https://api.openai.com/v1/agents/' + id);

async function runOffline(respond) {
  const calls = [];
  const result = await checkAgentAccess(placeholder, {transport:async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({url:String(url), method:init.method, redirect:init.redirect,
      authorized:headers.get('authorization') === 'Bearer ' + placeholder,
      beta:headers.get('openai-beta'), hasBody:init.body != null});
    return respond(String(url) === paths[0] ? GENERAL_AGENT_ID : SALES_AGENT_ID);
  }});
  assert.deepEqual(calls.sort((a,b) => a.url.localeCompare(b.url)),
    [...paths].sort((a,b) => a.localeCompare(b)).map(url => ({
      url, method:'GET', redirect:'error', authorized:true, beta:'agents=v1', hasBody:false
    })));
  return result;
}

test('Read exactly the two saved agents on the official host, with no sessions or redirects', async () => {
  const prior = process.env.OPENAI_BASE_URL;
  try {
    process.env.OPENAI_BASE_URL = 'https://offline.invalid/v1';
    const result = await runOffline(id => Response.json({id, instructions:'Private prompt'}));
    assert.deepEqual(result, {general:'ok', sales:'ok'});
  } finally {
    if (prior === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prior;
  }
});

test('Access failures and missing agents return independent status labels only', async () => {
  for (const [status, expected] of [[401,'unauthorized'], [403,'forbidden'], [404,'missing'], [429,'limited'], [503,'network']]) {
    const result = await runOffline(id => id === GENERAL_AGENT_ID
      ? Response.json({error:{message:'Private error ' + placeholder}}, {status})
      : Response.json({id}));
    assert.deepEqual(result, {general:expected, sales:'ok'});
  }
});

test('Wrong agent ID or missing ID cannot pass a successful HTTP response', async () => {
  const result = await runOffline(id => Response.json(id === GENERAL_AGENT_ID ? {id:SALES_AGENT_ID} : {}));
  assert.deepEqual(result, {general:'invalid', sales:'invalid'});
});

test('Transport errors and invalid JSON are masked, with no retries', async () => {
  const result = await runOffline(id => {
    if (id === SALES_AGENT_ID) throw new Error('Transport detail ' + placeholder);
    return new Response('broken JSON ' + placeholder, {headers:{'content-type':'application/json'}});
  });
  assert.deepEqual(result, {general:'invalid', sales:'network'});
});

test('Absent or malformed manual input never falls back to the machine API key', async () => {
  let calls = 0;
  for (const input of [undefined, null, '', ' ', 'bad\nvalue', 12]) {
    assert.deepEqual(await checkAgentAccess(input, {transport:async () => {calls++;}}),
      {general:'invalid', sales:'invalid'});
  }
  assert.equal(calls, 0);
});
