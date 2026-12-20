import assert from 'node:assert/strict';
import test from 'node:test';
import { topDemand, markdown } from '../scripts/x402-demand.mjs';

test('x402-demand: asks x402scan for top origins by buyers and converts USDC base units', async () => {
  let called;
  const fetchFn = async url => {
    called = url;
    const items = [{ origins: [{ origin: 'https://a.example', title: 'A | api' }], recipients: ['0x1'], facilitators: ['coinbase'],
      tx_count: 4, total_amount: 20000, unique_buyers: 3 }];
    return new Response(JSON.stringify({ result: { data: { json: { items } } } }));
  };
  const rows = await topDemand({ fetchFn, days: 7, limit: 5 });
  assert.match(called, /public\.sellers\.bazaar\.list\?input=/);
  const input = JSON.parse(decodeURIComponent(called.split('input=')[1])).json;
  assert.deepEqual(input, { pagination: { page: 0, page_size: 5 }, timeframe: 7, chain: 'base', sorting: { id: 'unique_buyers', desc: true } });
  assert.deepEqual(rows[0], { origin: 'https://a.example', title: 'A | api', buyers: 3, txs: 4, usd: 0.02, avgUsd: 0.005, facilitators: ['coinbase'] });
  assert.match(markdown(rows, { days: 7 }), /\| 1 \| https:\/\/a\.example \| A \/ api \| 3 \| 4 \| 0\.02 \| 0\.0050 \| coinbase \|/);
});
