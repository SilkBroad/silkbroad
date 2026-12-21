// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AD_REFRESH, startNode } from '../src/node.mjs';
import { CATALOG, exchange, getChangedJSON, getJSON, LISTINGS } from '../src/transport.mjs';
import { checkListing, clock, MAX_LISTING_TTL, publicID, sign } from '../src/protocol.mjs';

test('listings carry an ETag; a matching If-None-Match gets a bodiless 304', async t => {
  const key = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key, listen: '127.0.0.1:0', price: 3, peers: [] });
  t.after(() => seller.stop());
  const first = await getChangedJSON(seller.origin, LISTINGS);
  assert.match(first.etag, /^"[0-9a-f]{32}"$/);
  assert.equal(first.value.length, 1);
  assert.deepEqual(await getChangedJSON(seller.origin, LISTINGS, { etag: first.etag }), { unchanged: true });
  const stale = await getChangedJSON(seller.origin, LISTINGS, { etag: '"0"' });
  assert.deepEqual(stale.value, first.value);
  const raw = await exchange(seller.origin, LISTINGS, { headers: { 'if-none-match': first.etag } });
  assert.equal(raw.statusCode, 304);
  raw.resume();
});

test('public reads are open to other origins (CORS); /local/ reads are not', async t => {
  const key = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key, listen: '127.0.0.1:0', price: 3, peers: [] });
  t.after(() => seller.stop());
  const listings = await exchange(seller.origin, LISTINGS);
  assert.equal(listings.statusCode, 200);
  assert.equal(listings.headers['access-control-allow-origin'], '*');
  listings.resume();
  const local = await exchange(seller.origin, CATALOG);
  assert.equal(local.headers['access-control-allow-origin'], undefined);
  local.resume();
});

test('an unchanged peer is polled less and less often; a change resets the pace', async t => {
  const peerKey = generateKeyPairSync('ed25519').privateKey;
  let etag = '"a"';
  const seen = [];
  const peer = createServer((req, res) => {
    seen.push({ at: Date.now(), conditional: req.headers['if-none-match'] });
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); res.end(); return; }
    res.writeHead(200, { etag, 'content-type': 'application/json', 'content-length': 2 });
    res.end('[]');
  }).listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => peer.close());
  const buyer = await startNode({
    key: generateKeyPairSync('ed25519').privateKey, listen: '127.0.0.1:0', demand: 'x', bidMax: 1,
    peers: [{ id: publicID(peerKey), origin: 'http://127.0.0.1:' + peer.address().port }], pullInterval: 50,
  });
  t.after(() => buyer.stop());

  await sleep(1500);
  // A fixed 50 ms poll would be ~30 requests; doubling from 50 ms reaches ~5 in 1.5 s.
  assert.ok(seen.length >= 3 && seen.length <= 8, 'polls: ' + seen.length);
  assert.equal(seen[0].conditional, undefined);
  assert.ok(seen.slice(1).every(r => r.conditional === '"a"'));
  const gaps = seen.slice(1).map((r, i) => r.at - seen[i].at);
  assert.ok(gaps.at(-1) > 2 * gaps[0], 'gaps grow: ' + gaps.join(','));

  // New content: the next poll gets a 200 and the following polls are quick again.
  etag = '"b"';
  // The backed-off poll may be up to MAX_PULL_INTERVAL away; wait for it instead of a fixed sleep.
  for (let waited = 0; waited < 6000 && !seen.some(r => r.conditional === '"b"'); waited += 100) await sleep(100);
  const gapsText = () => seen.slice(1).map((r, i) => r.at - seen[i].at).join(',');
  const next = seen.findIndex(r => r.conditional === '"b"');
  assert.ok(next > 0, 'switched to the new ETag');
  // The poll that fetched "b" reset the pace to the base interval.
  assert.ok(seen[next].at - seen[next - 1].at < 400, 'reset gap: ' + gapsText() + ' ' + (seen[next].at - seen[next - 1].at));
});

test('listings live 30 min and are not re-signed between refreshes', async t => {
  assert.equal(MAX_LISTING_TTL, 1800);
  assert.equal(AD_REFRESH, 900);
  const seller = await startNode({ key: generateKeyPairSync('ed25519').privateKey, listen: '127.0.0.1:0', price: 3, peers: [] });
  t.after(() => seller.stop());
  const first = await getChangedJSON(seller.origin, LISTINGS);
  const body = first.value[0].body;
  assert.equal(body.expiresAt - body.issuedAt, MAX_LISTING_TTL);
  assert.doesNotThrow(() => checkListing(first.value[0]));
  await sleep(1100);
  assert.deepEqual(await getChangedJSON(seller.origin, LISTINGS, { etag: first.etag }), { unchanged: true });
  // One second past the limit is still rejected.
  const key = generateKeyPairSync('ed25519').privateKey;
  const now = clock();
  const long = sign('listing', { ...body, issuedAt: now, expiresAt: now + MAX_LISTING_TTL + 1 }, key);
  assert.throws(() => checkListing(long), /expiresAt/);
});

test('a pinned seller that stops answering drops out of the catalog', async t => {
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, peers: [] });
  const buyer = await startNode({
    key: generateKeyPairSync('ed25519').privateKey, listen: '127.0.0.1:0', demand: 'x', bidMax: 1,
    peers: [{ id: publicID(sellerKey), origin: seller.origin }], pullInterval: 50,
  });
  t.after(() => buyer.stop());
  const offers = async () => (await getJSON(buyer.origin, CATALOG)).filter(e => e.body.side === 'offer').length;
  for (let i = 0; i < 40 && await offers() === 0; i++) await sleep(50);
  assert.equal(await offers(), 1);
  await seller.stop();
  for (let i = 0; i < 100 && await offers() === 1; i++) await sleep(50);
  assert.equal(await offers(), 0);
});
