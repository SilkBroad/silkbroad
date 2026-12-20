import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { clock, encode, envelopeID, publicID, sign } from '../../src/protocol.mjs';
import { mock } from '../../src/inference.mjs';
import { CATALOG_SYNC_PROTOCOL, checkGossiped, GossipBudget, gossipPolicy, ListingBook, LISTINGS_PER_SIGNER, listingTopic, pullCatalog, startListingGossip } from './gossip.mjs';
import { multiaddr } from '@multiformats/multiaddr';
import { startPeerTransport } from './transport.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
const listing = (seller, { service = mock.id, price = 3, issuedAt = clock(), ttl = 180, port = 12345 } = {}) =>
  sign('listing', { side: 'offer', service, origin: 'http://127.0.0.1:' + port, details: mock.details,
    terms: { unit: 'simulated-credit/job', price }, issuedAt, expiresAt: issuedAt + ttl }, seller);
const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 50)); }
  return true;
};

test('book keeps the newest listing per seller and service, and stays bounded', () => {
  const book = new ListingBook(3), a = key(), now = clock();
  const first = listing(a, { issuedAt: now - 10 }), second = listing(a, { issuedAt: now, price: 4 });
  assert.equal(book.add(first), 'new');
  assert.equal(book.add(first), 'duplicate');
  assert.equal(book.add(second), 'new');
  assert.equal(book.add(first), 'stale');
  assert.deepEqual(book.catalog(), [second]);
  for (let i = 0; i < 2; i++) assert.equal(book.add(listing(key(), { ttl: 30 })), 'new');
  assert.equal(book.add(listing(key(), { ttl: 180 })), 'new', 'evicts the listing closest to expiry');
  assert.equal(book.size, 3);
  assert.equal(book.catalog().length, 3);
  const full = new ListingBook(1);
  full.add(listing(key(), { ttl: 180 }));
  assert.equal(full.add(listing(key())), 'full', 'fresh listings are not pushed out by newcomers');
  const tampered = { ...second, body: { ...second.body, terms: { ...second.body.terms, price: 1 } } };
  assert.throws(() => book.add(tampered), /signature/);
  assert.equal(book.catalog({ now: clock() + 181 }).length, 0, 'expired listings leave the catalog');
});

test('one key flooding 10x its slot cap does not evict other signers', () => {
  const book = new ListingBook(200), others = [];
  for (let i = 0; i < 50; i++) { const l = listing(key(), { ttl: 30 }); others.push(l); assert.equal(book.add(l), 'new'); }
  const flooder = key(), verdicts = {};
  for (let i = 0; i < LISTINGS_PER_SIGNER * 10; i++) {
    const v = book.add(listing(flooder, { service: `inference/flood-${i}-v1` }));
    verdicts[v] = (verdicts[v] ?? 0) + 1;
  }
  assert.deepEqual(verdicts, { new: LISTINGS_PER_SIGNER, full: LISTINGS_PER_SIGNER * 9 });
  assert.equal(book.size, 50 + LISTINGS_PER_SIGNER);
  const ids = new Set(book.catalog().map(envelopeID));
  for (const l of others) assert.ok(ids.has(envelopeID(l)), 'other signers keep their listings');
  assert.equal(book.signers, 51);
  const now = clock(), small = new ListingBook(10, 2), k = key();
  assert.equal(small.add(listing(k, { service: 'inference/a-v1', ttl: 5, issuedAt: now - 10 }), now - 8), 'new');
  assert.equal(small.add(listing(k, { service: 'inference/b-v1' })), 'new');
  assert.equal(small.add(listing(k, { service: 'inference/c-v1' })), 'new', 'an expired slot of the same signer is reused');
  assert.equal(small.add(listing(k, { service: 'inference/d-v1' })), 'full');
  assert.equal(small.add(listing(k, { service: 'inference/b-v1', price: 9, issuedAt: now + 1 })), 'new', 'updates within the cap still apply');
});

test('gossiped bytes must be a canonical live listing on its own service topic', () => {
  const l = listing(key());
  assert.deepEqual(checkGossiped(listingTopic(mock.id), encode(l)), l);
  assert.throws(() => checkGossiped(listingTopic('inference/other-v1'), encode(l)), /wrong service topic/);
  assert.throws(() => checkGossiped(listingTopic(mock.id), Buffer.from(JSON.stringify(l, null, 1))), /non-canonical/);
  assert.throws(() => checkGossiped(listingTopic(mock.id), Buffer.alloc(9000, 32)), /too large/);
  assert.throws(() => listingTopic('../x'), /versioned service/);
});

test('gossip budget is a per-peer token bucket with a bounded peer table', () => {
  let t = 0;
  const budget = new GossipBudget({ burst: 3, perSecond: 2, peers: 2, now: () => t });
  assert.deepEqual([1, 2, 3, 4].map(() => budget.take('a')), [true, true, true, false]);
  assert.equal(budget.take('b'), true, 'another peer has its own bucket');
  t = 500; assert.equal(budget.take('a'), true, 'refills at perSecond');
  assert.equal(budget.take('a'), false);
  t = 60000; assert.deepEqual([1, 2, 3, 4].map(() => budget.take('a')), [true, true, true, false], 'refill caps at burst');
  budget.take('c'); // table holds 2 peers: 'b' (least recently seen) is dropped and starts fresh
  assert.deepEqual([1, 2, 3, 4].map(() => budget.take('b')), [true, true, true, false]);
});

test('a peer flooding valid listings from fresh keys is bounded by its gossip budget; other peers still get through', async () => {
  const keys = [key(), key(), key()], ids = keys.map(publicID), seen = [];
  const nodes = [];
  try {
    // flooder (0) and honest peer (2) both connect to the middle node (1); no identity, stake or payment involved.
    nodes.push(await startPeerTransport({ key: keys[0], allowedKeys: [ids[1]], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: keys[1], allowedKeys: [ids[0], ids[2]], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: keys[2], allowedKeys: [ids[1]], gossip: [mock.id] }));
    const burst = 20;
    const gossip = [startListingGossip({ node: nodes[0], services: [mock.id] }),
      startListingGossip({ node: nodes[1], services: [mock.id], budget: new GossipBudget({ burst, perSecond: 1 }), observe: e => seen.push(e) }),
      startListingGossip({ node: nodes[2], services: [mock.id] })];
    await nodes[0].dial(nodes[1].getMultiaddrs()[0]);
    await nodes[2].dial(nodes[1].getMultiaddrs()[0]);
    const topic = listingTopic(mock.id);
    assert.ok(await until(() => nodes[1].services.pubsub.getMeshPeers(topic).length === 2 &&
      nodes[0].services.pubsub.getMeshPeers(topic).length && nodes[2].services.pubsub.getMeshPeers(topic).length), 'mesh formed');

    const start = Date.now();
    for (let i = 0; i < burst * 10; i++) await nodes[0].services.pubsub.publish(topic, encode(listing(key())));
    assert.ok(await until(() => seen.some(e => e.event === 'gossip-throttled' && e.peer === nodes[0].peerId.toString())), 'flooder throttled');
    await new Promise(r => setTimeout(r, 500));
    const allowed = burst + Math.ceil((Date.now() - start) / 1000) + 1;
    assert.ok(gossip[1].book.size <= allowed, `middle node stored ${gossip[1].book.size} > ${allowed}`);
    assert.ok(gossip[2].book.size <= allowed, 'and forwarded no more than that');

    const honest = listing(keys[2]);
    await gossip[2].publish(honest);
    assert.ok(await until(() => gossip[1].book.catalog().some(l => envelopeID(l) === envelopeID(honest))), 'honest peer is not throttled');
    gossip.forEach(g => g.stop());
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});

test('a listing crosses a line of four pinned peers; forged ones stop at the first hop', async () => {
  const keys = [key(), key(), key(), key()], ids = keys.map(publicID);
  const seen = keys.map(() => []);
  const nodes = [];
  try {
    for (let i = 0; i < 4; i++) {
      const neighbours = [ids[i - 1], ids[i + 1]].filter(Boolean);
      nodes.push(await startPeerTransport({ key: keys[i], allowedKeys: neighbours, gossip: [mock.id] }));
    }
    const gossip = nodes.map((node, i) => startListingGossip({ node, services: [mock.id], observe: e => seen[i].push(e) }));
    for (let i = 0; i < 3; i++) await nodes[i].dial(nodes[i + 1].getMultiaddrs()[0]);
    const topic = listingTopic(mock.id);
    assert.ok(await until(() => nodes.every((n, i) => (i === 0 || n.services.pubsub.getMeshPeers(topic).length) &&
      (i === 3 || nodes[i + 1].services.pubsub.getMeshPeers(topic).length))), 'mesh formed');

    const seller = keys[0], start = Date.now();
    const offer = listing(seller);
    await gossip[0].publish(offer);
    assert.ok(await until(() => gossip[3].book.size === 1), 'listing reached the far end');
    assert.ok(Date.now() - start < 10000);
    assert.deepEqual(gossip[3].book.catalog(), [offer]);

    // A newer listing from the same seller replaces the old one everywhere.
    const newer = listing(seller, { price: 5, issuedAt: offer.body.issuedAt + 2 });
    await gossip[0].publish(newer);
    assert.ok(await until(() => gossip[3].book.catalog()[0]?.body.terms.price === 5), 'update propagated');
    assert.equal(gossip[3].book.size, 1);

    // A peer that relays a forged listing is rejected at the first hop and the forgery goes no further.
    const forged = { ...offer, body: { ...offer.body, terms: { ...offer.body.terms, price: 0 }, issuedAt: offer.body.issuedAt + 1 } };
    await nodes[0].services.pubsub.publish(topic, encode(forged));
    assert.ok(await until(() => seen[1].some(e => e.event === 'gossip-rejected')), 'first hop rejected the forgery');
    await new Promise(r => setTimeout(r, 500));
    assert.equal(seen[2].filter(e => e.event === 'gossip-rejected').length, 0, 'forgery was not forwarded');
    assert.equal(gossip[3].book.catalog()[0].body.terms.price, 5);
    assert.ok(await until(() => nodes[1].services.pubsub.getScore(nodes[0].peerId.toString()) < 0, 3000), 'sender lost score');
    gossip.forEach(g => g.stop());
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});

test('a node that joins late pulls the live catalog from its first peer without waiting for re-announcements', async () => {
  const [a, b, c] = [key(), key(), key()], [ida, idb, idc] = [a, b, c].map(publicID);
  const nodes = [], seen = [];
  try {
    nodes.push(await startPeerTransport({ key: a, allowedKeys: [idb], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: b, allowedKeys: [ida, idc], gossip: [mock.id] }));
    const gossip = nodes.map(node => startListingGossip({ node, services: [mock.id] }));
    await Promise.all(gossip.map(g => g.ready));
    await nodes[0].dial(nodes[1].getMultiaddrs()[0]);
    const topic = listingTopic(mock.id);
    assert.ok(await until(() => nodes[0].services.pubsub.getMeshPeers(topic).length > 0), 'mesh formed');
    const offer = listing(a), other = listing(key(), { service: 'inference/other-v1' });
    await gossip[0].publish(offer);
    assert.ok(await until(() => gossip[1].book.size === 1), 'hub learned the offer');
    gossip[1].book.add(other); // a service the newcomer does not gossip is not sent to it

    // The newcomer connects after the announcement; nobody republishes.
    nodes.push(await startPeerTransport({ key: c, allowedKeys: [idb], gossip: [mock.id] }));
    const late = startListingGossip({ node: nodes[2], services: [mock.id], observe: e => seen.push(e) });
    await late.ready;
    const start = Date.now();
    await nodes[2].dial(nodes[1].getMultiaddrs()[0]);
    assert.ok(await until(() => late.book.size === 1, 5000), 'catalog pulled on join');
    assert.ok(Date.now() - start < 5000);
    assert.deepEqual(late.book.catalog(), [offer]);
    assert.ok(await until(() => seen.some(e => e.event === 'catalog-synced' && e.new === 1)));
    [...gossip, late].forEach(g => g.stop());
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});

test('catalog sync stops at the first forged listing and keeps the valid ones before it', async () => {
  const [a, b] = [key(), key()];
  const nodes = [];
  try {
    nodes.push(await startPeerTransport({ key: a, allowedKeys: [publicID(b)], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: b, allowedKeys: [publicID(a)], gossip: [mock.id] }));
    const good = listing(key()), forged = listing(key()), after = listing(key());
    forged.body = { ...forged.body, terms: { ...forged.body.terms, price: 0 } };
    // A dishonest peer serves raw lines: good, forged, good.
    await nodes[0].handle(CATALOG_SYNC_PROTOCOL, async stream => {
      for (const l of [good, forged, after]) stream.send(Buffer.concat([encode(l), Buffer.from('\n')]));
      await stream.close();
    });
    const connection = await nodes[1].dial(nodes[0].getMultiaddrs()[0]);
    const book = new ListingBook(), events = [];
    const counts = await pullCatalog({ connection, book, services: [mock.id], observe: e => events.push(e) });
    assert.equal(counts.new, 1);
    assert.deepEqual(book.catalog(), [good]);
    assert.match(events[0].message, /signature/);
    assert.equal(events[0].event, 'catalog-sync-failed');
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});

test('serve over peer transport: a seller listing reaches a buyer node two hops away through /local/catalog', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, CATALOG } = await import('../../src/transport.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const [a, b, c] = [key(), key(), key()], [ida, idb, idc] = [a, b, c].map(publicID);
  const http = [], p2p = [];
  try {
    http.push(await startNode({ key: a, listen: '127.0.0.1:0', peers: [], price: 3 }));
    http.push(await startNode({ key: b, listen: '127.0.0.1:0', peers: [], demand: 'relay', bidMax: 1 }));
    http.push(await startNode({ key: c, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5 }));
    const services = [mock.id];
    p2p.push(await serveOverPeerTransport({ key: a, http: http[0], gossipPeers: [{ id: idb }], services }));
    p2p.push(await serveOverPeerTransport({ key: b, http: http[1], gossipPeers: [{ id: ida, route: p2p[0].route }, { id: idc }], services }));
    p2p.push(await serveOverPeerTransport({ key: c, http: http[2], gossipPeers: [{ id: idb, route: p2p[1].route }], services }));
    const start = Date.now();
    const offerFrom = async () => (await getJSON(http[2].origin, CATALOG)).find(l => l.publicKey === ida && l.body.side === 'offer');
    let offer;
    while (!offer && Date.now() - start < 10000) { offer = await offerFrom(); if (!offer) await new Promise(r => setTimeout(r, 100)); }
    assert.ok(offer, 'seller offer reached the buyer node');
    assert.ok(Date.now() - start < 10000);
    assert.equal(offer.body.terms.price, 3);
    assert.deepEqual(offer, http[0].listings().find(l => l.body.side === 'offer'));
    // Bids share the service topic, so the middle node's bid reaches the seller's catalog too.
    assert.ok(await until(() => p2p[0].book.catalog().some(l => l.publicKey === idb)), 'bid reached the seller');
    const own = (await getJSON(http[0].origin, CATALOG)).filter(l => envelopeID(l) === envelopeID(offer));
    assert.ok(own.length <= 1, 'catalog holds one copy of each listing');
  } finally {
    await Promise.all(p2p.map(p => p.stop()));
    await Promise.all(http.map(h => h.stop()));
  }
});

test('serve over peer transport: an open gossip hub relays listings between peers it never pinned', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, CATALOG } = await import('../../src/transport.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const [hub, seller, buyer, stranger] = [key(), key(), key(), key()], [idh, ids] = [hub, seller].map(publicID);
  const http = [], p2p = [];
  try {
    http.push(await startNode({ key: hub, listen: '127.0.0.1:0', peers: [], demand: 'relay', bidMax: 1 }));
    http.push(await startNode({ key: seller, listen: '127.0.0.1:0', peers: [], price: 3 }));
    http.push(await startNode({ key: buyer, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5 }));
    const services = [mock.id];
    p2p.push(await serveOverPeerTransport({ key: hub, http: http[0], openGossip: true, services }));
    p2p.push(await serveOverPeerTransport({ key: seller, http: http[1], gossipPeers: [{ id: idh, route: p2p[0].route }], services }));
    p2p.push(await serveOverPeerTransport({ key: buyer, http: http[2], gossipPeers: [{ id: idh, route: p2p[0].route }], services }));
    const start = Date.now();
    let offer;
    while (!offer && Date.now() - start < 10000) {
      offer = (await getJSON(http[2].origin, CATALOG)).find(l => l.publicKey === ids && l.body.side === 'offer');
      if (!offer) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(offer, 'seller offer crossed the open hub to the buyer node');
    assert.deepEqual(offer, http[1].listings().find(l => l.body.side === 'offer'));
    // The hub took gossip only: it has no job handler, so an unpinned peer cannot send it a job.
    const node = await startPeerTransport({ key: stranger, allowedKeys: [idh], gossip: services });
    try {
      const connection = await node.dial(multiaddr(p2p[0].route));
      for (const name of ['/silkbroad/job/1.0.0', '/silkbroad/signed-inference/1.0.0']) await assert.rejects(connection.newStream(name), /protocol/i);
    } finally { await node.stop(); }
    // A pinned-only node still refuses the same stranger.
    const closed = await startPeerTransport({ key: stranger, allowedKeys: [ids], gossip: services });
    try {
      await closed.dial(multiaddr(p2p[1].route)).catch(() => {});
      assert.ok(await until(() => closed.getConnections().length === 0, 3000), 'pinned-only node drops the stranger');
    } finally { await closed.stop(); }
  } finally {
    await Promise.all(p2p.map(p => p.stop()));
    await Promise.all(http.map(h => h.stop()));
  }
});

// #114 through serve: a hub and two sellers (t trusted, u unknown) and two buyers, all pinning only the hub.
async function policyMarket({ hubPolicy, buyerPolicies }) {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, CATALOG } = await import('../../src/transport.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const [hub, t, u] = [key(), key(), key()], [idh, idt, idu] = [hub, t, u].map(publicID);
  const buyers = buyerPolicies.map(() => key());
  const http = [], p2p = [], services = [mock.id];
  const sees = async (i, id) => (await getJSON(http[3 + i].origin, CATALOG)).some(l => l.publicKey === id && l.body.side === 'offer');
  const close = async () => { await Promise.all(p2p.map(p => p.stop())); await Promise.all(http.map(h => h.stop())); };
  try {
    http.push(await startNode({ key: hub, listen: '127.0.0.1:0', peers: [], demand: 'relay', bidMax: 1 }));
    http.push(await startNode({ key: t, listen: '127.0.0.1:0', peers: [], price: 3 }));
    http.push(await startNode({ key: u, listen: '127.0.0.1:0', peers: [], price: 2 }));
    for (const b of buyers) http.push(await startNode({ key: b, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5 }));
    p2p.push(await serveOverPeerTransport({ key: hub, http: http[0], openGossip: true, services, policy: hubPolicy({ idt }) }));
    const pin = [{ id: idh, route: p2p[0].route }];
    for (const [i, b] of buyers.entries()) p2p.push(await serveOverPeerTransport({ key: b, http: http[3 + i], gossipPeers: pin, services, policy: buyerPolicies[i]({ idt }) }));
    p2p.push(await serveOverPeerTransport({ key: t, http: http[1], gossipPeers: pin, services }));
    p2p.push(await serveOverPeerTransport({ key: u, http: http[2], gossipPeers: pin, services }));
    return { sees, idt, idu, hubBook: p2p[0].book, close };
  } catch (error) { await close(); throw error; }
}

test('serve --relay trusted: the hub keeps an unknown seller\'s offer but forwards only the trusted one', { timeout: 30000 }, async () => {
  const m = await policyMarket({ hubPolicy: ({ idt }) => ({ relay: 'trusted', trusted: [idt] }), buyerPolicies: [() => ({})] });
  try {
    assert.ok(await until(() => m.sees(0, m.idt)), 'trusted offer crossed the --relay trusted hub');
    assert.ok(await until(() => m.hubBook.catalog().some(l => l.publicKey === m.idu)), 'hub keeps the unknown offer for itself');
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(await m.sees(0, m.idu), false, 'unknown offer was not relayed');
  } finally { await m.close(); }
});

test('serve --accept trusted: a buyer never shows an unknown seller\'s offer that its open peer relays', { timeout: 30000 }, async () => {
  const m = await policyMarket({ hubPolicy: () => ({}), buyerPolicies: [() => ({}), ({ idt }) => ({ accept: 'trusted', trusted: [idt] })] });
  try {
    assert.ok(await until(async () => await m.sees(0, m.idt) && await m.sees(0, m.idu)), '--accept all buyer sees both');
    assert.ok(await until(() => m.sees(1, m.idt)), '--accept trusted buyer sees the trusted offer');
    assert.equal(await m.sees(1, m.idu), false, '--accept trusted buyer never shows the unknown offer');
  } finally { await m.close(); }
});

test('trustPolicy: pinned, --trust-reporter, curator lists (gossiped or own) and own key', async () => {
  const { createTrustList } = await import('../../src/moderation.mjs');
  const { trustPolicy } = await import('./cli.mjs');
  const [self, pinned, extra, curator, listed, ownListed, stranger] = Array.from({ length: 7 }, key);
  const id = k => publicID(k);
  const gossiped = [createTrustList(curator, [id(listed)]), createTrustList(stranger, [id(stranger)])];
  const http = { sharedTrustLists: () => [createTrustList(self, [id(ownListed)])] };
  const trust = trustPolicy({ self: id(self), pinned: [id(pinned)], http, relay: 'trusted', accept: 'trusted', trusted: [id(extra)], curators: [id(curator)] });
  trust.gossiped(() => gossiped);
  for (const k of [self, pinned, extra, listed, ownListed]) assert.ok(trust.policy.relays(id(k)) && trust.policy.keeps(id(k)), 'trusted');
  assert.equal(trust.policy.keeps(id(stranger)), false, 'a list by an unnamed curator adds nobody');
  assert.equal(trust.policy.relays(id(stranger)), false);
  assert.throws(() => trustPolicy({ self: id(self), relay: 'some' }), /relay policy/);
});

test('serve over peer transport refuses bad gossip peers', async () => {
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const a = key(), http = { attachCatalog() {}, listings: () => [] };
  await assert.rejects(serveOverPeerTransport({ key: a, http }), /--gossip-peer/);
  await assert.rejects(serveOverPeerTransport({ key: a, http, openGossip: true }), /service/);
  await assert.rejects(serveOverPeerTransport({ key: a, http, gossipPeers: [{ id: publicID(a) }], services: [mock.id] }), /differ/);
  await assert.rejects(serveOverPeerTransport({ key: a, http, gossipPeers: [{ id: publicID(key()), route: '/ip4/10.0.0.1/tcp/1' }],
    services: [mock.id] }), /route/);
});

test('report book keeps signed live reports, bounded overall and per reporter', async () => {
  const { createReport, MAX_REPORTS } = await import('../../src/moderation.mjs');
  const { ReportBook, checkGossipedReport } = await import('./gossip.mjs');
  const reporter = key(), now = clock();
  const report = (subject = publicID(key()), at = now, k = reporter) => createReport(k, { subjectType: 'peer', subject, reason: 'spam' }, at);
  const book = new ReportBook(MAX_REPORTS + 1), first = report();
  assert.equal(book.add(first), 'new');
  assert.equal(book.add(first), 'duplicate');
  assert.throws(() => book.add({ ...first, body: { ...first.body, reason: 'fraud' } }), /signature/);
  for (let i = 1; i < MAX_REPORTS; i++) assert.equal(book.add(report()), 'new');
  assert.equal(book.add(report()), 'full', 'one reporter cannot take more than its share');
  assert.equal(book.add(report(undefined, now, key())), 'new');
  assert.equal(book.add(report(undefined, now, key())), 'full', 'book is bounded');
  assert.equal(book.current()[0].publicKey === reporter, false, 'newest first');
  assert.equal(book.current(now + 8 * 24 * 3600).length, 0, 'expired reports leave');
  assert.deepEqual(checkGossipedReport(encode(first)), first);
  assert.throws(() => checkGossipedReport(encode(listing(key()))), /kind/);
});

test('serve over peer transport: a shared report reaches /local/reports two hops away', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, LOCAL_REPORTS } = await import('../../src/transport.mjs');
  const { createReport } = await import('../../src/moderation.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const [a, b, c] = [key(), key(), key()], [ida, idb, idc] = [a, b, c].map(publicID);
  const shared = createReport(a, { subjectType: 'peer', subject: publicID(key()), reason: 'fraud' });
  const http = [], p2p = [];
  try {
    http.push(await startNode({ key: a, listen: '127.0.0.1:0', peers: [], price: 3, shareReports: [shared], reportGossip: true }));
    http.push(await startNode({ key: b, listen: '127.0.0.1:0', peers: [], demand: 'relay', bidMax: 1, reportGossip: true }));
    http.push(await startNode({ key: c, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5, reportGossip: true }));
    const services = [mock.id];
    p2p.push(await serveOverPeerTransport({ key: a, http: http[0], gossipPeers: [{ id: idb }], services }));
    p2p.push(await serveOverPeerTransport({ key: b, http: http[1], gossipPeers: [{ id: ida, route: p2p[0].route }, { id: idc }], services }));
    p2p.push(await serveOverPeerTransport({ key: c, http: http[2], gossipPeers: [{ id: idb, route: p2p[1].route }], services }));
    let got = [];
    const start = Date.now();
    while (!got.length && Date.now() - start < 15000) {
      got = (await getJSON(http[2].origin, LOCAL_REPORTS)).filter(r => envelopeID(r) === envelopeID(shared));
      if (!got.length) await new Promise(r => setTimeout(r, 100));
    }
    assert.deepEqual(got, [shared], 'report reached the far node');
    assert.equal(p2p[1].reports.size, 1);
  } finally {
    await Promise.all(p2p.map(p => p.stop()));
    await Promise.all(http.map(h => h.stop()));
  }
});

test('trust list book keeps the newest live list per curator, bounded', async () => {
  const { createTrustList } = await import('../../src/moderation.mjs');
  const { TrustListBook, checkGossipedTrustList } = await import('./gossip.mjs');
  const curator = key(), now = clock();
  const older = createTrustList(curator, [publicID(key())], now - 10), newer = createTrustList(curator, [publicID(key())], now);
  const book = new TrustListBook(2);
  assert.equal(book.add(older), 'new');
  assert.equal(book.add(older), 'duplicate');
  assert.equal(book.add(newer), 'new');
  assert.equal(book.add(older), 'stale');
  assert.deepEqual(book.current(), [newer]);
  assert.equal(book.add(createTrustList(key(), [publicID(key())])), 'new');
  assert.equal(book.add(createTrustList(key(), [publicID(key())])), 'full', 'book is bounded');
  assert.deepEqual(book.current(now, [publicID(curator)]), [newer], 'filter by curator');
  assert.equal(book.current(now + 31 * 24 * 3600).length, 0, 'expired lists leave');
  assert.deepEqual(checkGossipedTrustList(encode(newer)), newer);
  assert.throws(() => checkGossipedTrustList(encode(listing(key()))), /kind/);
});

test('serve over peer transport: a shared trust list reaches /local/trust-lists two hops away', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, LOCAL_TRUST_LISTS } = await import('../../src/transport.mjs');
  const { createTrustList } = await import('../../src/moderation.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const [a, b, c] = [key(), key(), key()], [ida, idb, idc] = [a, b, c].map(publicID);
  const shared = createTrustList(a, [publicID(key())]);
  const http = [], p2p = [];
  try {
    http.push(await startNode({ key: a, listen: '127.0.0.1:0', peers: [], price: 3, reportGossip: true, shareTrustLists: [shared] }));
    http.push(await startNode({ key: b, listen: '127.0.0.1:0', peers: [], demand: 'relay', bidMax: 1, reportGossip: true }));
    http.push(await startNode({ key: c, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5, reportGossip: true }));
    const services = [mock.id];
    p2p.push(await serveOverPeerTransport({ key: a, http: http[0], gossipPeers: [{ id: idb }], services }));
    p2p.push(await serveOverPeerTransport({ key: b, http: http[1], gossipPeers: [{ id: ida, route: p2p[0].route }, { id: idc }], services }));
    p2p.push(await serveOverPeerTransport({ key: c, http: http[2], gossipPeers: [{ id: idb, route: p2p[1].route }], services }));
    let got = [];
    const start = Date.now();
    while (!got.length && Date.now() - start < 15000) {
      got = await getJSON(http[2].origin, LOCAL_TRUST_LISTS + '?curator=' + ida);
      if (!got.length) await new Promise(r => setTimeout(r, 100));
    }
    assert.deepEqual(got, [shared], 'trust list reached the far node');
    assert.equal(p2p[1].trustLists.size, 1);
  } finally {
    await Promise.all(p2p.map(p => p.stop()));
    await Promise.all(http.map(h => h.stop()));
  }
});

test('a node that joins late pulls live reports and trust lists from its first peer, and stops at a forged one', async () => {
  const { createReport, createTrustList } = await import('../../src/moderation.mjs');
  const { ReportBook, TrustListBook, REPORT_SYNC_PROTOCOL, pullReports } = await import('./gossip.mjs');
  const [a, b, c] = [key(), key(), key()], [ida, idb, idc] = [a, b, c].map(publicID);
  const report = createReport(a, { subjectType: 'peer', subject: publicID(key()), reason: 'fraud' });
  const list = createTrustList(a, [publicID(key())]);
  const nodes = [], seen = [];
  try {
    nodes.push(await startPeerTransport({ key: a, allowedKeys: [idb], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: b, allowedKeys: [ida, idc], gossip: [mock.id] }));
    const gossip = nodes.map(node => startListingGossip({ node, services: [mock.id], reports: new ReportBook(), trustLists: new TrustListBook() }));
    await Promise.all(gossip.map(g => g.ready));
    await nodes[0].dial(nodes[1].getMultiaddrs()[0]);
    assert.ok(await until(() => nodes[0].services.pubsub.getMeshPeers(listingTopic(mock.id)).length > 0), 'mesh formed');
    await gossip[0].publishReport(report);
    await gossip[0].publishTrustList(list);
    assert.ok(await until(() => gossip[1].reports.size === 1 && gossip[1].trustLists.size === 1), 'hub learned both');

    // The newcomer connects after both announcements; nobody republishes.
    nodes.push(await startPeerTransport({ key: c, allowedKeys: [idb], gossip: [mock.id] }));
    const late = startListingGossip({ node: nodes[2], services: [mock.id], reports: new ReportBook(), trustLists: new TrustListBook(), observe: e => seen.push(e) });
    await late.ready;
    await nodes[2].dial(nodes[1].getMultiaddrs()[0]);
    assert.ok(await until(() => late.reports.size === 1 && late.trustLists.size === 1, 5000), 'reports and trust lists pulled on join');
    assert.deepEqual(late.reports.current(), [report]);
    assert.deepEqual(late.trustLists.current(), [list]);
    assert.ok(await until(() => seen.some(e => e.event === 'reports-synced' && e.new === 1) && seen.some(e => e.event === 'trust-lists-synced' && e.new === 1)));
    [...gossip, late].forEach(g => g.stop());

    // A dishonest peer serves raw lines: good, forged, good. The valid one before the forgery is kept.
    const forged = { ...report, body: { ...report.body, reason: 'spam' } };
    const after = createReport(key(), { subjectType: 'peer', subject: publicID(key()), reason: 'spam' });
    await nodes[0].unhandle(REPORT_SYNC_PROTOCOL);
    await nodes[0].handle(REPORT_SYNC_PROTOCOL, async stream => {
      for (const r of [report, forged, after]) stream.send(Buffer.concat([encode(r), Buffer.from('\n')]));
      await stream.close();
    });
    const connection = nodes[1].getConnections(nodes[0].peerId)[0];
    const book = new ReportBook(), events = [];
    const counts = await pullReports({ connection, reports: book, observe: e => events.push(e) });
    assert.equal(counts.new, 1);
    assert.deepEqual(book.current(), [report]);
    assert.equal(events[0].event, 'reports-sync-failed');
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});

test('gossip policy: own is always kept and relayed, trusted relays only trusted, accept trusted keeps only known keys', () => {
  const own = k => k === 'me', trusted = k => k === 't';
  const all = gossipPolicy({ own, trusted });
  assert.deepEqual(['me', 't', 'u'].map(all.keeps), [true, true, true]);
  assert.deepEqual(['me', 't', 'u'].map(all.relays), [true, true, true]);
  const relayTrusted = gossipPolicy({ relay: 'trusted', own, trusted });
  assert.deepEqual(['me', 't', 'u'].map(relayTrusted.relays), [true, true, false]);
  const ownOnly = gossipPolicy({ relay: 'own', own, trusted });
  assert.deepEqual(['me', 't', 'u'].map(ownOnly.relays), [true, false, false]);
  const picky = gossipPolicy({ accept: 'trusted', own, trusted });
  assert.deepEqual(['me', 't', 'u'].map(picky.keeps), [true, true, false]);
  assert.throws(() => gossipPolicy({ relay: 'some' }), /relay policy/);
  assert.throws(() => gossipPolicy({ accept: 'own' }), /accept policy/);
});

test('relay and accept policy: a --relay trusted hop forwards and serves only trusted signers; --accept trusted never stores unknown ones', async () => {
  // a -- b -- c, and e -- a. b relays only trusted signers; e keeps only trusted signers.
  const [a, b, c, d, e] = [key(), key(), key(), key(), key()], [ida, idb, idc, idd, ide] = [a, b, c, d, e].map(publicID);
  const sellerT = key(), sellerU = key(), idT = publicID(sellerT);
  const trusted = k => k === idT;
  const nodes = [], seen = { b: [], d: [] };
  try {
    nodes.push(await startPeerTransport({ key: a, allowedKeys: [idb, ide], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: b, allowedKeys: [ida, idc, idd], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: c, allowedKeys: [idb], gossip: [mock.id] }));
    nodes.push(await startPeerTransport({ key: e, allowedKeys: [ida], gossip: [mock.id] }));
    const gossip = [startListingGossip({ node: nodes[0], services: [mock.id] }),
      startListingGossip({ node: nodes[1], services: [mock.id], policy: gossipPolicy({ relay: 'trusted', trusted }), observe: x => seen.b.push(x) }),
      startListingGossip({ node: nodes[2], services: [mock.id] }),
      startListingGossip({ node: nodes[3], services: [mock.id], policy: gossipPolicy({ accept: 'trusted', trusted }) })];
    await Promise.all(gossip.map(g => g.ready));
    await nodes[0].dial(nodes[1].getMultiaddrs()[0]);
    await nodes[2].dial(nodes[1].getMultiaddrs()[0]);
    await nodes[3].dial(nodes[0].getMultiaddrs()[0]);
    const topic = listingTopic(mock.id);
    assert.ok(await until(() => nodes[0].services.pubsub.getMeshPeers(topic).length === 2 &&
      nodes[1].services.pubsub.getMeshPeers(topic).length === 2), 'mesh formed');

    const unknown = listing(sellerU), known = listing(sellerT);
    await gossip[0].publish(unknown);
    await gossip[0].publish(known);
    assert.ok(await until(() => gossip[2].book.size === 1), 'trusted listing crossed the policy hop');
    assert.deepEqual(gossip[2].book.catalog(), [known]);
    assert.equal(gossip[1].book.size, 2, 'the policy hop still keeps both for itself');
    assert.ok(await until(() => gossip[3].book.size === 1));
    await new Promise(r => setTimeout(r, 1000));
    assert.deepEqual(gossip[2].book.catalog(), [known], 'unknown listing was not forwarded');
    assert.deepEqual(gossip[3].book.catalog(), [known], '--accept trusted never stored the unknown listing');
    assert.equal(seen.b.filter(x => x.event === 'gossip-rejected').length, 0, 'ignored, not rejected');
    assert.ok(nodes[1].services.pubsub.getScore(nodes[0].peerId.toString()) >= 0, 'sender not penalised');

    // Sync on join follows the same policy: a newcomer behind b is served only the trusted listing.
    nodes.push(await startPeerTransport({ key: d, allowedKeys: [idb], gossip: [mock.id] }));
    const late = startListingGossip({ node: nodes[4], services: [mock.id], observe: x => seen.d.push(x) });
    await late.ready;
    await nodes[4].dial(nodes[1].getMultiaddrs()[0]);
    assert.ok(await until(() => seen.d.some(x => x.event === 'catalog-synced')), 'synced');
    assert.deepEqual(late.book.catalog(), [known]);
    [...gossip, late].forEach(g => g.stop());
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});

test('catalog sync: a node on --accept trusted counts unknown signers as ignored and stores none of them', async () => {
  const [a, b] = [key(), key()], [ida, idb] = [a, b].map(publicID);
  const sellerT = key(), idT = publicID(sellerT);
  const nodes = [], seen = [];
  try {
    nodes.push(await startPeerTransport({ key: a, allowedKeys: [idb], gossip: [mock.id] }));
    const hub = startListingGossip({ node: nodes[0], services: [mock.id] });
    await hub.ready;
    const known = listing(sellerT), unknown = listing(key());
    hub.book.add(known); hub.book.add(unknown);
    nodes.push(await startPeerTransport({ key: b, allowedKeys: [ida], gossip: [mock.id] }));
    const picky = startListingGossip({ node: nodes[1], services: [mock.id], observe: x => seen.push(x),
      policy: gossipPolicy({ accept: 'trusted', trusted: k => k === idT }) });
    await picky.ready;
    await nodes[1].dial(nodes[0].getMultiaddrs()[0]);
    assert.ok(await until(() => seen.some(x => x.event === 'catalog-synced')));
    const synced = seen.find(x => x.event === 'catalog-synced');
    assert.equal(synced.new, 1);
    assert.equal(synced.ignored, 1);
    assert.deepEqual(picky.book.catalog(), [known]);
    hub.stop(); picky.stop();
  } finally {
    await Promise.all(nodes.map(n => n.stop()));
  }
});
