// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { ago, hexInt, layoutClusters, overall, parseBlock, priceBands, summarizeCatalog, summarizeListings } from '../site/status-core.js';

const entry = (id, price, description) => ({ id, service: `x402/call-${price}-v1`, price, method: 'GET', description });

test('summarizeCatalog counts categories, prices and keeps the cheapest entry per category', () => {
  const s = summarizeCatalog({
    updatedAt: '2026-12-21T00:00:00Z', atomsPerCredit: 1000, sources: [{ source: 'a.example', read: 3 }],
    entries: [
      entry('0000000000000001', 6, 'Weather forecast for a city, hourly and daily'),
      entry('0000000000000002', 2, 'Current weather, temperature and rain forecast'),
      entry('0000000000000003', 11, 'Translate text between languages'),
      { id: 'bad', price: 'x' },
    ],
  });
  assert.equal(s.count, 3);
  assert.deepEqual(s.price, { min: 2, median: 6, max: 11 });
  assert.deepEqual(s.histogram, [{ price: 2, count: 1 }, { price: 6, count: 1 }, { price: 11, count: 1 }]);
  assert.equal(s.categories[0].slug, 'weather');
  assert.equal(s.categories[0].count, 2);
  assert.equal(s.categories[0].cheapest.id, '0000000000000002');
  assert.deepEqual(s.sources, [{ source: 'a.example', read: 3 }]);
  assert.equal(s.categories.reduce((n, c) => n + c.count, 0), 3);
});

test('priceBands groups the ladder into six bands', () => {
  const bands = priceBands([{ price: 2, count: 5 }, { price: 4, count: 2 }, { price: 11, count: 1 }, { price: 50, count: 7 }]);
  assert.equal(bands.length, 6);
  assert.deepEqual(bands.map(b => b.count), [5, 2, 0, 1, 0, 7]);
});

test('summarizeListings reads offers, resale tiers and freshness from signed listings', () => {
  const now = 1_000_000;
  const listing = (service, price) => ({ publicKey: 'K', body: { side: 'offer', service, issuedAt: now - 120, expiresAt: now + 600,
    terms: { price }, details: { routes: ['/dns4/p.example/tcp/443/wss/p2p/X'], payment: { chainId: 8453 } } } });
  const s = summarizeListings([listing('embeddings/bge-small-v1', 2), listing('x402/call-2-v1', 2), listing('x402/call-7-v1', 7)], now);
  assert.equal(s.offers, 3);
  assert.equal(s.resaleTiers, 2);
  assert.equal(s.cheapestTier, 2);
  assert.equal(s.signedAgo, 120);
  assert.equal(s.expiresIn, 600);
  assert.deepEqual(s.chainIds, [8453]);
  assert.deepEqual(s.others, ['embeddings/bge-small-v1']);
  assert.equal(summarizeListings('nope').offers, 0);
});

test('overall names what is down or degraded', () => {
  const c = (name, state) => ({ name, state });
  assert.equal(overall([c('A', 'up'), c('B', 'up')]).state, 'up');
  assert.equal(overall([c('A', 'up'), c('B', 'pending')]).state, 'pending');
  assert.deepEqual(overall([c('A', 'down'), c('B', 'degraded'), c('C', 'up')]), { state: 'down', title: 'Partial outage: A, B' });
  assert.deepEqual(overall([c('A', 'degraded'), c('B', 'up')]), { state: 'degraded', title: 'Degraded: A' });
  assert.equal(overall([c('A', 'down'), c('B', 'down')]).state, 'down');
});

test('parseBlock and ago', () => {
  const b = parseBlock({ number: '0x10', timestamp: '0x5', transactions: ['0x1', '0x2'], baseFeePerGas: '0x3b9aca00', gasUsed: '0x32', gasLimit: '0x64' });
  assert.deepEqual(b, { number: 16, timestamp: 5, txs: 2, baseFeeGwei: 1, fullness: 0.5 });
  assert.equal(parseBlock({ number: 'zz' }), null);
  assert.ok(Number.isNaN(hexInt('12')));
  assert.equal(ago(5), '5s ago');
  assert.equal(ago(600), '10 min ago');
  assert.equal(ago(5400), '1.5 h ago');
  assert.equal(ago(NaN), 'unknown');
});

test('layoutClusters keeps clusters inside the map, off the hub and apart from each other', () => {
  const cats = Array.from({ length: 28 }, (_, i) => ({ slug: 'c' + i, title: 'C' + i, count: 6000 - i * 200 }));
  const map = layoutClusters(cats);
  assert.equal(map.length, 28);
  for (const c of map) {
    assert.ok(c.x > 0 && c.x < 1 && c.y > 0 && c.y < 1, c.slug);
    assert.ok(Math.hypot((c.x - 0.5) * 1.8, c.y - 0.5) >= c.r * 1.25 + 0.15, c.slug + ' clear of the hub');
  }
  assert.deepEqual(layoutClusters(cats), map, 'deterministic');
});
