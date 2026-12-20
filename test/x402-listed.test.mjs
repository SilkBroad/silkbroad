import test from 'node:test';
import assert from 'node:assert/strict';
import { findListed } from '../scripts/x402-listed.mjs';

const pages = [
  { items: [{ resource: 'https://a.test/x' }, { resource: 'https://node.example/x402/e' }], pagination: { total: 3 } },
  { items: [{ resource: 'https://b.test/y' }], pagination: { total: 3 } },
];

test('findListed pages through the list and returns matching entries', async () => {
  const seen = [];
  const r = await findListed('https://fac.test/discovery/resources', 'node.example', async url => {
    seen.push(url);
    const offset = Number(new URL(url).searchParams.get('offset'));
    return Response.json(pages[offset === 0 ? 0 : 1]);
  }, { limit: 2 });
  assert.deepEqual(seen, ['https://fac.test/discovery/resources?limit=2&offset=0', 'https://fac.test/discovery/resources?limit=2&offset=2']);
  assert.equal(r.scanned, 3);
  assert.equal(r.total, 3);
  assert.deepEqual(r.matches.map(m => m.resource), ['https://node.example/x402/e']);
});

test('findListed reports a failing page instead of throwing', async () => {
  const r = await findListed('https://fac.test/d', 'x', async () => new Response('no', { status: 401 }));
  assert.match(r.error, /-> 401/);
  assert.equal(r.scanned, 0);
});

test('findListed waits and retries a rate-limited page', async () => {
  let calls = 0; const waits = [];
  const r = await findListed('https://fac.test/d', 'b.test', async () => (++calls === 1
    ? new Response('slow down', { status: 429, headers: { 'retry-after': '2' } })
    : Response.json({ items: [{ resource: 'https://b.test/y' }], pagination: { total: 1 } })),
  { sleep: async ms => { waits.push(ms); } });
  assert.deepEqual(waits, [2000]);
  assert.equal(r.matches.length, 1);
  assert.equal(r.error, undefined);
});
