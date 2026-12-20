import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from '../scripts/x402scan-register.mjs';

test('x402scan-register: checks discovery, then registers the origin with a tRPC mutation', async () => {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    const data = url.includes('checkDiscovery') ? { found: true, resources: ['x'] } : { success: true, registered: 1 };
    return new Response(JSON.stringify({ result: { data: { json: data } } }));
  };
  const out = await register('https://node.example/x402/foo', { fetchFn });
  assert.equal(out.origin, 'https://node.example');
  assert.deepEqual(out.registered, { success: true, registered: 1 });
  assert.match(calls[0].url, /public\.resources\.checkDiscovery\?input=/);
  assert.deepEqual(JSON.parse(decodeURIComponent(calls[0].url.split('input=')[1])), { json: { origin: 'https://node.example', bustCache: true } });
  assert.equal(calls[1].method, 'POST');
  assert.match(calls[1].url, /public\.resources\.registerFromOrigin$/);
  assert.deepEqual(JSON.parse(calls[1].body), { json: { origin: 'https://node.example' } });
  const checked = await register('https://node.example', { fetchFn, check: true });
  assert.equal(checked.registered, undefined);
});

test('x402scan-register: tRPC errors and non-JSON answers are thrown', async () => {
  await assert.rejects(register('https://a.example', { fetchFn: async () => new Response(JSON.stringify({ error: { json: { message: 'nope' } } })) }), /nope/);
  await assert.rejects(register('https://a.example', { fetchFn: async () => new Response('<html>', { status: 403 }) }), /HTTP 403/);
});
