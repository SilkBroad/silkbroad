// SPDX-License-Identifier: Apache-2.0
// `silkbroad mcp` with no node of your own, and search_x402 over an x402 resale catalog.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { withNodes } from '../support/local-demo.mjs';
import { withMcp } from '../support/mcp.mjs';
import { asOffer, catalogSource, searchEntries } from '../src/x402-catalog.mjs';

const wordCount = fileURLToPath(new URL('../examples/connectors/word-count.mjs', import.meta.url));
const call = async (rpc, name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const ENTRIES = [
  { id: 'https://api.example/weather', service: 'x402/call-2-v1', price: 2, method: 'GET', description: 'Weather forecast by city', example: { city: 'Kyiv' } },
  { id: 'https://api.example/price', service: 'x402/call-5-v1', price: 5, method: 'POST', description: 'Token price feed' },
  { id: 42, service: 'x402/call-1-v1', price: 1 },
];

test('searchEntries matches every word, honours max price and limit, skips malformed entries', () => {
  assert.deepEqual(searchEntries(ENTRIES, { q: 'WEATHER city' }).map(e => e.price), [2]);
  assert.deepEqual(searchEntries(ENTRIES, { q: 'x402' }).map(e => e.price), [2, 5]);
  assert.deepEqual(searchEntries(ENTRIES, { maxPrice: 4 }).map(e => e.price), [2]);
  assert.equal(searchEntries(ENTRIES, { limit: 1 }).length, 1);
  assert.deepEqual(asOffer(ENTRIES[0]).buy_service_input, { resource: 'https://api.example/weather', input: { city: 'Kyiv' } });
  assert.equal(asOffer(ENTRIES[1]).usd, 0.005);
  assert.deepEqual(asOffer(ENTRIES[1]).buy_service_input.input, {});
});

test('catalogSource caches and keeps the last good copy when a refresh fails', async () => {
  let t = 0, calls = 0, fail = false;
  const fetchImpl = async () => { calls++; if (fail) throw new Error('down'); return new Response(JSON.stringify({ entries: ENTRIES, atomsPerCredit: 1000 })); };
  const read = catalogSource('https://x.example/c.json', { fetchImpl, now: () => t });
  assert.equal((await read()).count, 3);
  await read();
  assert.equal(calls, 1);
  t = 11 * 60 * 1000; fail = true;
  assert.equal((await read()).count, 3);
  assert.equal(calls, 2);
  await assert.rejects(catalogSource('https://x.example/c.json', { fetchImpl })(), /cannot read the x402 catalog/);
  assert.throws(() => catalogSource('file:///etc/passwd'), /http/);
});

test('silkbroad mcp without --node lists and buys from the pinned seller and searches the x402 catalog', async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ count: 3, updatedAt: 1, atomsPerCredit: 1000, entries: ENTRIES }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const catalogURL = `http://127.0.0.1:${server.address().port}/catalog.json`;
  try {
    await withNodes(async n => {
      await withMcp(n, 4, async ({ rpc }) => {
        const found = (await call(rpc, 'search_x402', { query: 'weather' })).structuredContent;
        assert.equal(found.catalog_size, 3);
        assert.deepEqual(found.results.map(r => [r.service, r.price, r.buy_service_input.resource]),
          [['x402/call-2-v1', 2, 'https://api.example/weather']]);
        assert.equal((await call(rpc, 'search_x402', { limit: 99 })).isError, true);

        const listed = (await call(rpc, 'list_offers', { service: 'text/word-count-v1' })).structuredContent.offers;
        assert.deepEqual(listed.map(o => [o.service, o.price, o.seller]), [['text/word-count-v1', 3, n.sellerID]]);
        const bought = await call(rpc, 'buy_service', { service: 'text/word-count-v1', input: { text: 'one two' } });
        assert.equal(bought.isError, false, bought.content[0].text);
        assert.deepEqual(JSON.parse(bought.structuredContent.output), { words: 2 });

        const bid = await call(rpc, 'post_bid', { requirements: 'x', max_price: 1 });
        assert.equal(bid.isError, true);
        assert.match(bid.content[0].text, /own node/);
      }, ['--no-peer-transport', '--x402-catalog', catalogURL], { noNode: true });
    }, { sellerArgs: ['--connector', wordCount] });
  } finally { server.close(); }
});
