// The site's catalog page logic (site/catalog-core.js): search, prices and the buy command it shows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peerOrigin } from '../src/protocol.mjs';
import { ENTRY, BASE_USDC, buyCommand, search, usd } from '../site/catalog-core.js';
import { ENTRY_NODES } from '../src/entry-nodes.mjs';

const entries = [
  { id: 'a1', service: 'x402/call-2-v1', price: 2, method: 'GET', description: 'Weather forecast by city', example: { city: "O'Hare" } },
  { id: 'b2', service: 'x402/call-9-v1', price: 9, method: 'POST', description: 'Translate text' },
];

test('search matches every word, case-insensitively, within the price cap', () => {
  assert.deepEqual(search(entries, { q: 'WEATHER city' }).map(e => e.id), ['a1']);
  assert.deepEqual(search(entries, { q: 'post' }).map(e => e.id), ['b2']);
  assert.deepEqual(search(entries, {}).map(e => e.id), ['a1', 'b2']);
  assert.deepEqual(search(entries, { maxPrice: 5 }).map(e => e.id), ['a1']);
  assert.deepEqual(search(entries, { q: 'weather translate' }), []);
});

test('prices show in USD at 1000 atoms per credit', () => {
  assert.equal(usd(2), '$0.002');
  assert.equal(usd(26), '$0.026');
});

test('the buy command pins the listed entry node and caps payment at the offer price', () => {
  assert.equal(ENTRY.id, ENTRY_NODES[0].id);
  assert.equal(ENTRY.origin, ENTRY_NODES[0].origin);
  const cmd = buyCommand(entries[0]);
  assert.match(cmd, new RegExp(`^node silkbroad.mjs buy --key buyer.key .*\\n  --peer ${ENTRY.id}@${ENTRY.origin}:443 `));
  assert.ok(!cmd.includes('--node'), 'a newcomer has no node of their own');
  assert.equal(peerOrigin(`${ENTRY.origin}:443`), `${ENTRY.origin}:443`);
  assert.ok(cmd.includes(`--peer-cert ${ENTRY.id}=public`), 'HTTPS entry node needs the public CA pin');
  assert.match(cmd, /--service x402\/call-2-v1 --cap 2 /);
  assert.match(cmd, /--pay-max 2000$/);
  assert.match(cmd, /--pay base --pay-mainnet/);
  assert.ok(cmd.includes(BASE_USDC));
  // The input survives shell quoting, including a single quote.
  assert.ok(cmd.includes(`--input '{"resource":"a1","input":{"city":"O'\\''Hare"}}'`));
});
