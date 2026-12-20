import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_USDC, candidate, candidates, discover, markdown } from '../scripts/x402-discover.mjs';

const v1 = (resource, amount, extra = {}) => ({
  resource, type: 'http', x402Version: 1, lastUpdated: '2026-12-01T00:00:00Z',
  accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: String(amount), asset: BASE_USDC.toUpperCase().replace('0X', '0x'),
    payTo: '0x1111111111111111111111111111111111111111', description: 'Weather  now',
    outputSchema: { input: { method: 'post', type: 'http' } }, ...extra }],
});
const v2 = (resource, amount, network = 'eip155:8453') => ({
  resource, type: 'http', x402Version: 2,
  accepts: [{ scheme: 'exact', network, amount: String(amount), asset: BASE_USDC, payTo: '0x2222222222222222222222222222222222222222' }],
  metadata: { description: 'Search | web' },
});

test('keeps Base mainnet USDC endpoints within the price cap, v1 and v2', () => {
  assert.deepEqual(candidate(v1('https://a.example/w', 1000), 50000), {
    url: 'https://a.example/w', atoms: 1000, usd: 0.001, method: 'POST', description: 'Weather now',
    payTo: '0x1111111111111111111111111111111111111111', host: 'a.example', lastUpdated: '2026-12-01T00:00:00Z',
  });
  assert.equal(candidate(v2('https://b.example/s', 20000), 50000).method, 'GET');
  assert.equal(candidate(v2('https://b.example/s', 20000), 50000).description, 'Search | web');
});

test('drops other networks, assets, schemes, prices over the cap and non-https resources', () => {
  assert.equal(candidate(v2('https://b.example/s', 1000, 'eip155:84532'), 50000), null);
  assert.equal(candidate(v2('https://b.example/s', 1000, 'solana'), 50000), null);
  assert.equal(candidate(v1('https://a.example/w', 1000, { asset: '0x0000000000000000000000000000000000000001' }), 50000), null);
  assert.equal(candidate(v1('https://a.example/w', 1000, { scheme: 'upto' }), 50000), null);
  assert.equal(candidate(v1('https://a.example/w', 60000), 50000), null);
  assert.equal(candidate(v1('https://a.example/w', 0), 50000), null);
  assert.equal(candidate(v1('http://a.example/w', 1000), 50000), null);
  assert.equal(candidate({ ...v1('https://a.example/w', 1000), type: 'mcp' }, 50000), null);
});

test('sorts cheapest first, one row per URL, and renders a table', () => {
  const list = candidates([v1('https://c.example/x', 5000), v2('https://b.example/s', 3000), v1('https://c.example/x', 4000)]);
  assert.deepEqual(list.map(c => [c.url, c.atoms]), [['https://b.example/s', 3000], ['https://c.example/x', 4000]]);
  assert.match(markdown(list), /\| 0\.003 \| GET \| https:\/\/b\.example\/s \| Search \\\| web \|/);
});

test('pages through the discovery list until a short page', async () => {
  const urls = [];
  const items = await discover(async url => {
    urls.push(url);
    const offset = Number(new URL(url).searchParams.get('offset'));
    return { items: offset < 4 ? [v2(`https://p.example/${offset}`, 1), v2(`https://p.example/${offset + 1}`, 1)] : [v2('https://p.example/last', 1)] };
  }, { limit: 2 });
  assert.equal(items.length, 5);
  assert.equal(urls.length, 3);
});
