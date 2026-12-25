// The site's sellers page logic (site/market-core.js) and its buy command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BASE_USDC } from '../site/catalog-core.js';
import { MARKET_URL, marketBuyCommand, marketRows, priceLabel, searchRows } from '../site/market-core.js';
import { ENTRY_NODES } from '../src/entry-nodes.mjs';
import { MARKET } from '../src/transport.mjs';

const key = 'A'.repeat(43);
const ad = (service, price, details, extra = {}) => ({ publicKey: key, body: { side: 'offer', service, origin: 'https://s.example:443', terms: { price }, details, expiresAt: 2000, ...extra } });
const usdc = { chainId: 8453, token: BASE_USDC.toLowerCase(), atomsPerCredit: 1000 };

test('live USDC offers come first; expired, malformed and non-offer records are left out', () => {
  const rows = marketRows([ad('a/demo-v1', 1, {}), ad('a/test-v1', 1, { payment: { ...usdc, chainId: 84532 } }), ad('a/live-v1', 2, { payment: usdc, description: 'Weather' }),
    ad('a/old-v1', 1, {}, { expiresAt: 5 }), ad('a/x-v1; rm -rf', 1, {}), ad('a/bid-v1', 1, {}, { side: 'bid' }), null, { ...ad('a/k-v1', 1, {}), publicKey: '$(id)' }], 1000);
  assert.deepEqual(rows.map(r => [r.service, r.kind]), [['a/live-v1', 'live'], ['a/test-v1', 'test'], ['a/demo-v1', 'unpaid']]);
  assert.deepEqual(rows.map(priceLabel), ['$0.002', 'Test network', 'Unpaid demo']);
  assert.equal(priceLabel({ kind: 'live', atoms: 1_500_000 }), '$1.50');
  assert.equal(priceLabel({ kind: 'live', atoms: 20_000_000 }), '$20.00');
  assert.equal(searchRows(rows, { live: true }).length, 1);
  assert.equal(searchRows(rows, { q: 'WEATHER' }).length, 1);
  assert.deepEqual(marketRows({ error: 'x' }), []);
});

test('the buy command names the seller and quotes what the seller wrote', () => {
  const [row] = marketRows([ad('a/live-v1', 2, { payment: usdc, exampleInput: { city: "O'Hare $(id)" } })], 1000);
  const cmd = marketBuyCommand(row);
  assert.ok(cmd.includes(`--seller=${key}`) && cmd.includes('--pay-max 2000'));
  assert.ok(cmd.includes(`--input '{"city":"O'\\''Hare $(id)"}'`));
  assert.equal(marketBuyCommand({ ...row, kind: 'test' }), null);
  assert.equal(MARKET_URL, ENTRY_NODES[0].origin + MARKET);
});
