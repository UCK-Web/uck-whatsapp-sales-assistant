import test from 'node:test';
import assert from 'node:assert/strict';
import {shouldRefresh} from '../control.mjs';

// No control HTTP calls, server launches, credential reads or actual prompts.
const old = {configured:true, state:'read', participants:[], autoEnroll:true};
const idle = {...old, configured:false, state:'ready'};
const current = {...old, metaStorageVersion:1, metaSaved:true};
const busy = {...old, participants:[{state:'read'}, {state:'received'}]};
const unexpected = () => assert.fail('unexpected status read or upgrade prompt');

test('login start never attempts to replace a running backend', async () => {
  assert.equal(await shouldRefresh(false, unexpected, unexpected), false);
});

test('manual start leaves a backend with credential storage support running', async () => {
  for (const metaStorageVersion of [1, 2]) {
    assert.equal(await shouldRefresh(true, () => ({...current, metaStorageVersion}), unexpected), false);
  }
});

test('old automatic reception requires interactive consent and a second status check', async () => {
  const calls = [];
  const read = () => { calls.push('read'); return old; };
  await assert.rejects(shouldRefresh(true, read, () => false), /取消更新/);
  assert.deepEqual(calls, ['read']);
  calls.length = 0;
  assert.equal(await shouldRefresh(true, read, () => {calls.push('confirm'); return true;}), true);
  assert.deepEqual(calls, ['read','confirm','read']);
});

test('an unconfigured ready server is rechecked without prompting', async () => {
  assert.equal(await shouldRefresh(true, () => idle, unexpected), true);
  for (const next of [old, {...idle, state:'stopped'}, current, false]) {
    const states = [idle, next];
    await assert.rejects(shouldRefresh(true, () => states.shift(), unexpected), /未执行更新/);
  }
});

test('paused, processing or changed sessions cannot be replaced', async () => {
  for (const state of [busy, {...old, state:'received'}, {...idle, state:'stopped'}]) {
    await assert.rejects(shouldRefresh(true, () => state, unexpected), /未就绪/);
  }
  for (const next of [busy, current, idle, false]) {
    const states = [old, next];
    await assert.rejects(shouldRefresh(true, () => states.shift(), () => true), /未执行更新/);
  }
});
