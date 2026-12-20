import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../scripts/agent402-register.mjs';

test('agent402-register: POSTs the origin (not the full URL) to the index and returns its answer', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ ok: true, queued: 1 })); };
  const out = await register('https://node.example/x402/foo', { fetchFn });
  assert.deepEqual(out, { origin: 'https://node.example', status: 200, ok: true, body: { ok: true, queued: 1 } });
  assert.equal(calls[0].url, 'https://agent402.tools/api/index/register');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { origin: 'https://node.example' });
});

test('agent402-register: a refusal keeps its status and text', async () => {
  const out = await register('https://a.example', { fetchFn: async () => new Response('no 402 found', { status: 422 }) });
  assert.equal(out.ok, false);
  assert.equal(out.status, 422);
  assert.equal(out.body, 'no 402 found');
});

test('agent402-register: a 200 with listed:false is not ok', async () => {
  const body = { listed: false, origin: 'https://a.example', error: 'submission list is full' };
  const out = await register('https://a.example', { fetchFn: async () => new Response(JSON.stringify(body)) });
  assert.equal(out.ok, false);
  assert.equal(out.body.error, 'submission list is full');
});
