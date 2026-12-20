import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clock, encode, envelopeID, publicID, sha256, sign } from '../../src/protocol.mjs';
import { makeJob } from '../../src/buyer.mjs';
import { mock } from '../../src/inference.mjs';
import { createPeerBuyer } from './buyer.mjs';
import { attachSellerBridge, checkRoute, JOB_PROTOCOLS, LEGACY_JOB_PROTOCOL, PROTOCOL, peerID, requestPeerJob, startPeerTransport } from './transport.mjs';
import { ENTRY_NODES } from '../../src/entry-nodes.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
function fixture() {
  const buyer = key(), seller = key(), other = key(), relay = key();
  const peer = { id: publicID(seller), origin: 'http://127.0.0.1:12345' };
  const offer = sign('listing', { side: 'offer', service: mock.id, origin: peer.origin, details: mock.details,
    terms: { unit: 'simulated-credit/job', price: 3 }, issuedAt: clock(), expiresAt: clock() + 180 }, seller);
  const job = makeJob(offer, buyer, 4, { prompt: 'Synthetic validation control.' });
  const route = '/ip4/127.0.0.1/tcp/12345/p2p/' + peerID(peer.id);
  return { buyer, seller, other, relay, peer, offer, job, route };
}
function fakeNode(f, frames, failDial = false) {
  const state = { dials: 0, sends: [], aborted: 0 };
  const stream = {
    status: 'closed', send(bytes) { state.sends.push(Buffer.from(bytes)); return true; },
    close: async () => {}, abort() { state.aborted++; },
    async *[Symbol.asyncIterator]() { for (const frame of frames) yield Buffer.concat([encode(frame), Buffer.from('\n')]); },
  };
  const node = { peerId: { toString: () => peerID(publicID(f.buyer)) }, async dial(_, { signal, force }) {
    state.dials++; assert.equal(force, true); assert.equal(signal.aborted, false);
    if (failDial) throw new Error('controlled dial refusal');
    return { remotePeer: { toString: () => peerID(f.peer.id) }, remoteAddr: { toString: () => f.route }, newStream: async () => stream };
  } };
  return { node, state };
}
function validFrames(f) {
  const requestHash = envelopeID(f.job), text = 'synthetic output';
  return [sign('chunk', { requestHash, seq: 0, text }, f.seller), sign('receipt', {
    requestHash, seq: 1, outputHash: sha256(Buffer.from(text)), simulatedCharged: 3, settlement: 'local-simulation-only',
  }, f.seller)];
}

test('route hints require the exact app-derived peer identity and explicit owned relay', () => {
  const f = fixture(), relay = peerID(publicID(f.relay));
  assert.equal(checkRoute(f.route, f.peer.id).toString(), f.route);
  const via = '/ip4/127.0.0.1/tcp/12345/p2p/' + relay + '/p2p-circuit/p2p/' + peerID(f.peer.id);
  assert.equal(checkRoute(via, f.peer.id, [relay]).toString(), via);
  for (const bad of [f.route.replace('127.0.0.1', '0.0.0.0'), f.route.replace('/ip4/127.0.0.1', '/dns4/example.invalid'),
    f.route.replace('/tcp/12345', '/tcp/0'), f.route.replace('/tcp/12345', '/tcp/99999'), f.route + '/http', 'x'.repeat(513)]) {
    assert.throws(() => checkRoute(bad, f.peer.id));
  }
  assert.throws(() => checkRoute(f.route, publicID(f.other)), /pinned seller/);
  assert.throws(() => checkRoute(via, f.peer.id), /pinned/);
});

// serve --gossip-peer entry dials these, so each route must carry its node's own libp2p identity (#241).
test('every listed public entry point has a route for its own node key', () => {
  assert.ok(ENTRY_NODES.length > 0);
  for (const { id, route, origin } of ENTRY_NODES) {
    assert.equal(checkRoute(route, id).toString(), route);
    assert.match(route, /^\/dns4\/[^/]+\/tcp\/443\/wss\/p2p\//);
    assert.match(origin, /^https:\/\/[^/]+$/);
  }
});

test('same signed job bytes and ordinary response verification over transport adapter', async () => {
  const f = fixture(), fake = fakeNode(f, validFrames(f));
  const result = await requestPeerJob({ ...f, node: fake.node });
  assert.equal(result.output, 'synthetic output');
  assert.equal(result.receipt.body.simulatedCharged, 3);
  assert.equal(result.transport.path, 'direct');
  assert.equal(fake.state.dials, 1); assert.equal(fake.state.sends.length, 1);
  assert.deepEqual(fake.state.sends[0], encode(f.job));
});

// Neutral job stream (#242, spec transport.md): buyers offer /silkbroad/job/1.0.0 first and fall back to the former
// name, so a buyer reaches both an updated seller and one still on the old name.
test('job stream: new name first, falls back to the former signed-inference name', { timeout: 20000 }, async () => {
  assert.equal(PROTOCOL, '/silkbroad/job/1.0.0');
  assert.deepEqual([...JOB_PROTOCOLS], [PROTOCOL, LEGACY_JOB_PROTOCOL]);
  for (const name of [PROTOCOL, LEGACY_JOB_PROTOCOL]) {
    const f = fixture(), frames = validFrames(f), seen = [];
    const seller = await startPeerTransport({ key: f.seller, allowedKeys: [publicID(f.buyer)] });
    const buyer = await startPeerTransport({ key: f.buyer, allowedKeys: [publicID(f.seller)] });
    try {
      await seller.handle(name, async (stream, connection) => {
        for await (const _ of stream); // the buyer half-closes after the job
        seen.push({ protocol: stream.protocol, peer: connection.remotePeer.toString() });
        for (const frame of frames) stream.send(Buffer.concat([encode(frame), Buffer.from('\n')]));
        await stream.close();
      });
      const route = seller.getMultiaddrs()[0].toString();
      const result = await requestPeerJob({ ...f, node: buyer, route });
      assert.equal(result.output, 'synthetic output');
      assert.deepEqual(seen, [{ protocol: name, peer: peerID(publicID(f.buyer)) }]);
    } finally { await buyer.stop(); await seller.stop(); }
  }
  // The seller bridge serves both names.
  const f = fixture(), node = await startPeerTransport({ key: f.seller, allowedKeys: [publicID(f.buyer)] });
  try {
    await attachSellerBridge({ node, seller: { id: publicID(f.seller), origin: f.peer.origin }, buyerKeys: [publicID(f.buyer)] });
    for (const name of JOB_PROTOCOLS) assert.ok(node.getProtocols().includes(name), name);
  } finally { await node.stop(); }
});

test('wrong response signer, swapped request, overcharge, bad hash and truncation fail without a second dispatch', async () => {
  for (const fault of ['signer', 'request', 'charge', 'hash', 'truncated', 'tamper']) {
    const f = fixture(), frames = validFrames(f);
    if (fault === 'signer') frames[0] = sign('chunk', frames[0].body, f.other);
    if (fault === 'request') frames[0] = sign('chunk', { ...frames[0].body, requestHash: '0'.repeat(64) }, f.seller);
    if (fault === 'charge') frames[1] = sign('receipt', { ...frames[1].body, simulatedCharged: 4 }, f.seller);
    if (fault === 'hash') frames[1] = sign('receipt', { ...frames[1].body, outputHash: '0'.repeat(64) }, f.seller);
    if (fault === 'truncated') frames.pop();
    if (fault === 'tamper') frames[0].body.text = 'changed';
    const fake = fakeNode(f, frames);
    await assert.rejects(requestPeerJob({ ...f, node: fake.node }), undefined, fault);
    assert.equal(fake.state.dials, 1); assert.equal(fake.state.sends.length, 1);
  }
});

test('wrong signed offer/job/buyer/cap/expiry fail before any dial', async () => {
  for (const fault of ['offer', 'buyer', 'cap', 'expired', 'quote', 'signature']) {
    const f = fixture(), fake = fakeNode(f, []);
    if (fault === 'offer') f.job = sign('job', { ...f.job.body, offerId: '0'.repeat(64) }, f.buyer);
    if (fault === 'buyer') f.job = sign('job', f.job.body, f.other);
    if (fault === 'cap') f.job = sign('job', { ...f.job.body, maxCredits: 2 }, f.buyer);
    if (fault === 'expired') f.job = sign('job', { ...f.job.body, issuedAt: clock() - 31, expiresAt: clock() - 1 }, f.buyer);
    if (fault === 'quote') f.offer = sign('listing', { ...f.offer.body, details: { ...mock.details, quoteRequired: true } }, f.seller);
    if (fault === 'signature') f.offer.body.terms.price = 1;
    await assert.rejects(requestPeerJob({ ...f, node: fake.node }), undefined, fault);
    assert.equal(fake.state.dials, 0);
  }
});

test('buyer reserves full cap and cannot retry or switch after any unconfirmed attempt', async () => {
  const f = fixture(), fake = fakeNode(f, [], true);
  const buyer = createPeerBuyer({ node: fake.node, key: f.buyer, totalCap: 4 });
  const options = { ...f, service: mock.id, model: 'mock-echo', prompt: 'Synthetic control.', maxPrice: 4 };
  await assert.rejects(buyer.buy(options), /controlled dial refusal/);
  assert.deepEqual(buyer.status(), { totalCap: 4, charged: 0, held: 4, available: 0, active: false, uncertain: true, dispatches: 0 });
  await assert.rejects(buyer.buy({ ...options, route: f.route.replace('12345', '12346') }), /unconfirmed/);
  assert.equal(fake.state.dials, 1);
});

test('buyer refuses mismatched model and price before reservation', async () => {
  const f = fixture(), fake = fakeNode(f, []);
  const buyer = createPeerBuyer({ node: fake.node, key: f.buyer, totalCap: 4 });
  for (const options of [{ maxPrice: 2 }, { maxPrice: 4, model: 'other' }]) {
    await assert.rejects(buyer.buy({ ...f, service: mock.id, model: 'mock-echo', prompt: 'Synthetic control.', ...options }));
  }
  assert.equal(buyer.status().held, 0); assert.equal(fake.state.dials, 0);
});

test('documented entrypoint: real independent loopback keys, two relays, wrong seller and actual relay loss', { timeout: 20000 }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./smoke.mjs', import.meta.url)), '--run'],
    { timeout: 15000, env: { PATH: '/usr/bin:/bin' } });
  const report = JSON.parse(stdout);
  assert.deepEqual(report.successful.map(row => row.applicationPath), ['direct', 'relayed', 'relayed']);
  assert.equal(new Set(report.successful.map(row => row.requestHash)).size, 3);
  assert.equal(report.wrongSeller.adapterInvocations, 0); assert.equal(report.wrongSeller.dispatches, 0);
  assert.equal(report.loss.adapterInvocations, 1); assert.equal(report.loss.dispatches, 1);
  assert.equal(report.loss.forwardedFinalReceipts, 0); assert.equal(report.loss.verifiedFinalReceipts, 0);
  assert.equal(report.loss.reservedCapHeld, 4); assert.equal(report.loss.retryBlocked, true);
  assert.equal(report.natTraversalVerified, false);
});


test('dispatch snapshots caller envelopes before async dial and honors an already-aborted signal', async () => {
  const f = fixture(), fake = fakeNode(f, validFrames(f));
  const dial = fake.node.dial;
  fake.node.dial = async (...args) => {
    const connection = await dial(...args);
    f.offer.body.terms.price = 99;
    f.job.body.maxCredits = 99;
    return connection;
  };
  const expectedJob = encode(f.job);
  const result = await requestPeerJob({ ...f, node: fake.node });
  assert.equal(result.receipt.body.simulatedCharged, 3);
  assert.deepEqual(fake.state.sends[0], expectedJob);
  const next = fixture(), stopped = fakeNode(next, []);
  await assert.rejects(requestPeerJob({ ...next, node: stopped.node, signal: AbortSignal.abort() }));
  assert.equal(stopped.state.dials, 0);
});

test('CLI: serve --peer-transport and buy --peer-route trade one job over libp2p', { timeout: 30000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--peer', buyerID + '@http://' + buyerAddr,
      '--peer-transport', '--peer-transport-buyer=' + buyerID, '--peer-transport-ws', '0'),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer),
  ]);
  const status = await eventually(() => children[0].output().split('\n').filter(Boolean).map(JSON.parse)
    .find(line => line.status === 'peer-transport'), 'peer route printed', 200);
  assert.match(status.route, new RegExp('^/ip4/127\\.0\\.0\\.1/tcp/[0-9]+/p2p/' + peerID(sellerID) + '$'));
  await eventually(async () => (await getJSON('http://' + buyerAddr, CATALOG)).some(ad => ad.publicKey === sellerID), 'catalog', 200);
  const lines = (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--prompt', 'Synthetic CLI transport check.', '--peer-route', status.route)).split('\n').map(JSON.parse);
  const receipt = lines.at(-1);
  assert.equal(receipt.kind, 'receipt');
  assert.equal(receipt.publicKey, sellerID);
  assert.equal(receipt.body.simulatedCharged, 3);
  assert.equal(lines.filter(line => line.kind === 'chunk').map(line => line.body.text).join(''), 'mock: Synthetic CLI transport check.');
  // The same job travels over the seller's WebSocket listener (what a TLS tunnel would forward to).
  assert.match(status.wsRoute, new RegExp('^/ip4/127\\.0\\.0\\.1/tcp/[0-9]+/ws/p2p/' + peerID(sellerID) + '$'));
  const overWs = (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--prompt', 'Over WebSocket.', '--peer-route', status.wsRoute)).split('\n').map(JSON.parse);
  assert.equal(overWs.at(-1).kind, 'receipt');
  assert.equal(overWs.filter(line => line.kind === 'chunk').map(line => line.body.text).join(''), 'mock: Over WebSocket.');
  // A route that names another key is refused before any job leaves the buyer.
  await assert.rejects(cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--prompt', 'x', '--peer-route', status.route.replace(peerID(sellerID), peerID(buyerID))), /pinned seller/);
});

test('CLI: serve starts the peer transport by default; --no-peer-transport keeps it HTTP-only (#107)', { timeout: 30000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-default-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [onAddr, offAddr] = await ports(2);
  const key = join(dir, 'seller.key'), id = await cli('keygen', '--out', key);
  await Promise.all([
    start(children, '--bind', onAddr, '--key', key, '--offer', '3'),
    start(children, '--bind', offAddr, '--key', key, '--offer', '3', '--no-peer-transport'),
  ]);
  const lines = child => child.output().split('\n').filter(Boolean).map(JSON.parse);
  const status = await eventually(() => lines(children[0]).find(line => line.status === 'peer-transport'), 'default peer route printed', 200);
  assert.match(status.route, new RegExp('^/ip4/127\\.0\\.0\\.1/tcp/[0-9]+/p2p/' + peerID(id) + '$'));
  await sleep(500);
  assert.equal(lines(children[1]).some(line => line.status === 'peer-transport'), false);
});

test('an open-admission offer signs its libp2p routes and takes a job from a buyer it never pinned (#107)', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { offerRoutes } = await import('../../src/protocol.mjs');
  const { inferenceTarget } = await import('../../src/inference.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const { startPeerTransport } = await import('./transport.mjs');
  const seller = key(), stranger = key(), id = publicID(seller);
  const http = await startNode({ key: seller, listen: '127.0.0.1:0', peers: [], price: 3, openAdmission: true });
  let p2p, node;
  try {
    assert.throws(() => http.attachRoutes(['/ip4/127.0.0.1/tcp/1/p2p/' + peerID(publicID(stranger))]), /own peer ID/);
    p2p = await serveOverPeerTransport({ key: seller, http, openJobs: true, services: [mock.id] });
    const offer = http.listings().find(l => l.body.side === 'offer');
    assert.deepEqual(offerRoutes(offer), [p2p.route]);
    node = await startPeerTransport({ key: stranger, allowedKeys: [id] });
    const buyer = createPeerBuyer({ node, key: stranger, totalCap: 3 });
    const target = inferenceTarget();
    const result = await buyer.buy({ peer: { id, origin: http.origin }, offer, route: offerRoutes(offer)[0],
      service: target.service, model: target.model, prompt: 'Synthetic validation control.', maxPrice: 3 });
    assert.equal(result.receipt.body.simulatedCharged, 3);
    assert.ok(result.output.length > 0);
  } finally {
    await node?.stop();
    await p2p?.stop();
    await http.stop();
  }
});

// #154: a paid open-admission offer over libp2p. The payment value travels on the stream after the job and the
// seller's HTTP node checks it with its own payment hook, as for an HTTP buyer.
test('a paid offer takes its payment over libp2p; no or a bad payment runs nothing (#154)', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { offerRoutes } = await import('../../src/protocol.mjs');
  const { inferenceTarget } = await import('../../src/inference.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const { startPeerTransport } = await import('./transport.mjs');
  const seller = key(), stranger = key(), id = publicID(seller);
  const authorized = [], delivered = [], outcomes = [];
  const payment = {
    details: { scheme: 'exact-eip3009', chainId: 84532, token: '0x4ed1ff679e295d36af42a40087878bce203062ac', payTo: '0x00000000000000000000000000000000000000aa', atomsPerCredit: 1000 },
    async authorize({ jobId, header }) {
      if (header !== 'ok:' + jobId || authorized.includes(jobId)) throw new Error('bad payment');
      authorized.push(jobId);
      return { credit: 42 }; // seller-reported prepaid balance, forwarded as the credit line (#156)
    },
    async delivered({ jobId, charged }) { delivered.push({ jobId, charged }); },
  };
  const http = await startNode({ key: seller, listen: '127.0.0.1:0', peers: [], price: 3, openAdmission: true, payment });
  let p2p, node;
  try {
    p2p = await serveOverPeerTransport({ key: seller, http, openJobs: true, services: [mock.id] });
    const offer = http.listings().find(l => l.body.side === 'offer');
    node = await startPeerTransport({ key: stranger, allowedKeys: [id] });
    const target = inferenceTarget();
    const peer = { id, origin: http.origin }, route = offerRoutes(offer)[0];
    const order = { peer, offer, route, service: target.service, model: target.model, prompt: 'Synthetic validation control.', maxPrice: 3 };
    // No payment method: refused before any dial.
    await assert.rejects(createPeerBuyer({ node, key: stranger, totalCap: 3 }).buy(order), /offer requires payment/);
    // A payment the seller refuses: no output, nothing delivered.
    const bad = Object.assign(async () => 'forged', { outcome: (...args) => outcomes.push(args) });
    await assert.rejects(createPeerBuyer({ node, key: stranger, totalCap: 3 }).buy({ ...order, pay: bad }));
    assert.deepEqual(delivered, []);
    assert.equal(outcomes.at(-1)[1], false);
    // A valid payment: the job runs and the seller's hook settles exactly that job.
    const pay = Object.assign(async (_offer, _job, jobId) => 'ok:' + jobId, { outcome: (...args) => outcomes.push(args) });
    const result = await createPeerBuyer({ node, key: stranger, totalCap: 3 }).buy({ ...order, pay });
    assert.equal(result.receipt.body.settlement, 'exact-eip3009');
    assert.deepEqual(authorized, [result.requestHash]);
    for (let i = 0; i < 100 && !delivered.length; i++) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(delivered, [{ jobId: result.requestHash, charged: 3 }]);
    assert.deepEqual(outcomes.at(-1), [result.requestHash, true, 42, 3]);
  } finally {
    await node?.stop();
    await p2p?.stop();
    await http.stop();
  }
});

test('the payment line after a job is bounded printable ASCII (#154)', async () => {
  const { splitRequest } = await import('./transport.mjs');
  const f = fixture(), job = encode(f.job);
  assert.deepEqual(splitRequest(job), { job: f.job });
  assert.deepEqual(splitRequest(Buffer.concat([job, Buffer.from('\nabc_-=')])), { job: f.job, payment: 'abc_-=' });
  for (const bad of ['\n', '\nhas space', '\n' + 'a'.repeat(1025), '\nok\nmore'])
    assert.throws(() => splitRequest(Buffer.concat([job, Buffer.from(bad)])), /invalid payment line|too large/);
});

test('a leading credit=<atoms> line is the seller-reported balance, however the stream is split (#156)', async () => {
  const { creditLine } = await import('./transport.mjs');
  const read = async (pieces) => {
    const { frames, credit } = creditLine((async function* () { for (const p of pieces) yield Buffer.from(p); })());
    let out = '';
    for await (const chunk of frames) out += chunk.toString();
    return { out, credit: credit() };
  };
  const frame = '{"kind":"chunk"}\n';
  assert.deepEqual(await read(['credit=997\n' + frame]), { out: frame, credit: 997 });
  assert.deepEqual(await read(['cre', 'dit=', '0', '\n{"k', 'ind":"chunk"}\n']), { out: frame, credit: 0 });
  assert.deepEqual(await read([frame]), { out: frame, credit: undefined });
  assert.deepEqual(await read(['{', '"kind":"chunk"}\n']), { out: frame, credit: undefined });
  for (const bad of ['credit=\n', 'credit=01\n', 'credit=-1\n', 'credit=9007199254740992\n', 'credit=' + '1'.repeat(80)])
    await assert.rejects(read([bad + frame]), /invalid credit line/);
});

test('offer routes need open admission', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const seller = key();
  const http = await startNode({ key: seller, listen: '127.0.0.1:0', peers: [], price: 3 });
  try {
    await assert.rejects(serveOverPeerTransport({ key: seller, http, openJobs: true, services: [mock.id] }), /open admission/);
  } finally { await http.stop(); }
});

test('CLI: daily spend caps count buys over the default libp2p route and over --peer-route (#160)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-caps-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key'), journal = join(dir, 'spend.sqlite');
  const [sellerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    route = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID)?.body.details?.routes?.[0];
    return route !== undefined;
  }, 'routed offer in catalog', 200);
  const buy = (...extra) => cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--prompt', 'Capped.', '--spend-journal', journal, '--daily-cap', '7', ...extra).then(out => out.split('\n').map(JSON.parse));
  const first = await buy();
  assert.ok(first.some(line => line.status === 'peer-route'));
  assert.equal(first.at(-1).body.simulatedCharged, 3);
  const second = await buy('--peer-route', route);
  assert.equal(second.at(-1).body.simulatedCharged, 3);
  const db = new DatabaseSync(journal);
  assert.deepEqual(db.prepare("SELECT state, amount FROM spends ORDER BY rowid").all().map(r => [r.state, r.amount]), [['spent', 3], ['spent', 3]]);
  db.close();
  // 6 of 7 spent: the price-3 offer no longer fits, on the route or over the HTTP fallback.
  await assert.rejects(buy('--peer-route', route), /daily spend cap reached/);
  await assert.rejects(buy(), /daily spend cap reached/);
});

test('CLI: buy --job-out saves the signed job over the default libp2p route and over --peer-route (#162)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-jobout-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key'), verifierKey = join(dir, 'verifier.key');
  const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), cli('keygen', '--out', verifierKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    route = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID)?.body.details?.routes?.[0];
    return route !== undefined;
  }, 'routed offer in catalog', 200);
  for (const [name, extra] of [['default', []], ['route', ['--peer-route', route]]]) {
    const request = join(dir, name + '-job.json'), receipt = join(dir, name + '-receipt.json'), output = join(dir, name + '-output.txt');
    const frames = (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
      '--prompt', 'Keep the job.', '--job-out', request, ...extra)).split('\n').map(JSON.parse);
    if (name === 'default') assert.ok(frames.some(line => line.status === 'peer-route'));
    const terminal = frames.at(-1);
    assert.equal(terminal.body.simulatedCharged, 3);
    const job = JSON.parse(await readFile(request, 'utf8'));
    assert.equal(job.publicKey, buyerID);
    await writeFile(receipt, JSON.stringify(terminal) + '\n');
    await writeFile(output, frames.filter(f => f.body?.text !== undefined).map(f => f.body.text).join(''));
    // The saved job is accepted as the request of an attestation, as on HTTP.
    const attestation = JSON.parse(await cli('attest', '--key', verifierKey, '--seller=' + sellerID,
      '--receipt', receipt, '--request', request, '--output', output));
    assert.ok(attestation.signature);
  }
});

test('CLI: connector buys (--input) go over the default libp2p route and over --peer-route (#168)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-input-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  const connector = new URL('../../examples/connectors/word-count.mjs', import.meta.url).pathname;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '2', '--open-admission', '--connector', connector),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    route = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID && ad.body.service === 'text/word-count-v1')?.body.details?.routes?.[0];
    return route !== undefined;
  }, 'routed connector offer in catalog', 200);
  const buy = ['buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--service', 'text/word-count-v1', '--input', '{"text":"one two three"}'];
  for (const [name, extra] of [['default', []], ['route', ['--peer-route', route]]]) {
    const request = join(dir, name + '-job.json');
    const frames = (await cli(...buy, '--job-out', request, ...extra)).split('\n').map(JSON.parse);
    assert.equal(frames.some(line => line.status === 'peer-route'), name === 'default');
    const receipt = frames.at(-1);
    assert.equal(receipt.publicKey, sellerID);
    assert.equal(receipt.body.simulatedCharged, 2);
    assert.equal(JSON.parse(frames.filter(f => f.body?.text !== undefined).map(f => f.body.text).join('')).words, 3);
    const job = JSON.parse(await readFile(request, 'utf8'));
    assert.equal(job.publicKey, buyerID);
    assert.deepEqual(job.body.input, { text: 'one two three' });
  }
  // #170: --preflight checks the offer's listing, then still goes over the route (default and explicit).
  for (const extra of [[], ['--peer-route', route]]) {
    const frames = (await cli(...buy, '--preflight', ...extra)).split('\n').map(JSON.parse);
    assert.equal(frames.some(line => line.status === 'peer-route'), extra.length === 0);
    assert.equal(frames.at(-1).body.simulatedCharged, 2);
  }
  // A catalog offer the seller no longer lists: the default route falls back to HTTP, --peer-route fails unsent.
  const { createServer } = await import('node:http');
  const { encode, loadKey, sign } = await import('../../src/protocol.mjs');
  const { buyOverPeerTransport } = await import('./cli.mjs');
  const live = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID && ad.body.service === 'text/word-count-v1');
  const stale = sign(live.kind, { ...live.body, expiresAt: live.body.expiresAt - 1 }, loadKey(sellerKey));
  const stub = createServer((request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(encode([stale])));
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  t.after(() => stub.close());
  const order = { node: 'http://127.0.0.1:' + stub.address().port, key: loadKey(buyerKey), peers: [{ id: sellerID, origin: 'http://' + sellerAddr }],
    cap: 4, input: { text: 'stale' }, target: { service: 'text/word-count-v1' }, onChunk() {}, preflight: true };
  assert.equal(await buyOverPeerTransport(order), undefined);
  await assert.rejects(buyOverPeerTransport({ ...order, route }), /no longer lists this offer/);
});

test('CLI: buy --grant-out takes a sealed grant over the default libp2p route and over --peer-route (#172)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm, readFile, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-grant-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  const connector = new URL('../../examples/connectors/kubeconfig-grant.mjs', import.meta.url).pathname;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '5', '--open-admission', '--connector', connector),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    route = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID && ad.body.details?.delivery === 'side')?.body.details?.routes?.[0];
    return route !== undefined;
  }, 'routed side-delivery offer in catalog', 200);
  for (const [name, extra] of [['default', []], ['route', ['--peer-route', route]]]) {
    const grantFile = join(dir, name + '-grant.json');
    const out = await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '5',
      '--service', 'access/kubeconfig-v1', '--input', '{"namespace":"demo"}', '--grant-out', grantFile, ...extra);
    const frames = out.split('\n').map(JSON.parse);
    assert.equal(frames.some(line => line.status === 'peer-route'), name === 'default');
    assert.equal(frames.find(line => line.status === 'grant-saved')?.kind, 'kubeconfig');
    assert.equal(frames.at(-1).publicKey, sellerID);
    assert.equal(frames.at(-1).body.simulatedCharged, 5);
    const grant = JSON.parse(await readFile(grantFile, 'utf8'));
    assert.equal(grant.namespace, 'demo');
    assert.doesNotMatch(out, new RegExp(grant.kubeconfig.match(/token: (\S+)/)[1]));
    assert.equal((await stat(grantFile)).mode & 0o777, 0o600);
  }
});

test('CLI: buy --review-with reviews a job bought over the default libp2p route and over --peer-route (#164)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const { checkAttestation } = await import('../../src/verification.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-review-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr, reviewerAddr] = await ports(3);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key'), reviewerKey = join(dir, 'reviewer.key');
  const [sellerID, buyerID, reviewerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), cli('keygen', '--out', reviewerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr, reviewerPeer = reviewerID + '@http://' + reviewerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    start(children, '--bind', reviewerAddr, '--key', reviewerKey, '--review-service', '--offer', '1', '--peer=' + buyerID + '@http://' + buyerAddr, '--no-peer-transport'),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + reviewerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    const catalog = await getJSON('http://' + buyerAddr, CATALOG);
    route = catalog.find(ad => ad.publicKey === sellerID)?.body.details?.routes?.[0];
    return route !== undefined && catalog.some(ad => ad.publicKey === reviewerID);
  }, 'routed offer and reviewer in catalog', 200);
  for (const [name, extra] of [['default', []], ['route', ['--peer-route', route]]]) {
    const saved = join(dir, name + '-attestation.json');
    const frames = (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
      '--prompt', 'Review me.', '--review-with=' + reviewerPeer, '--review-cap', '1', '--attestation-out', saved, ...extra)).split('\n').map(JSON.parse);
    if (name === 'default') assert.ok(frames.some(line => line.status === 'peer-route'));
    const attestation = frames.pop(), reviewReceipt = frames.pop(), receipt = frames.pop();
    assert.equal(receipt.publicKey, sellerID);
    assert.equal(receipt.body.simulatedCharged, 3);
    assert.equal(reviewReceipt.publicKey, reviewerID);
    assert.equal(reviewReceipt.body.simulatedCharged, 1);
    assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')), attestation);
    // The mock output is not a JSON object, so json-object-v1 fails it; the attestation is bound to the libp2p receipt.
    assert.equal(checkAttestation({ verifier: reviewerID, seller: sellerID, receipt, attestation }).passes, false);
  }
});

test('CLI: buy --review-with buys the review over the reviewer\'s signed libp2p route (#195)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const { checkAttestation } = await import('../../src/verification.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-review-route-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr, reviewerAddr] = await ports(3);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key'), reviewerKey = join(dir, 'reviewer.key');
  const [sellerID, , reviewerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), cli('keygen', '--out', reviewerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr, reviewerPeer = reviewerID + '@http://' + reviewerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    start(children, '--bind', reviewerAddr, '--key', reviewerKey, '--review-service', '--offer', '1', '--open-admission'),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + reviewerPeer, '--no-peer-transport'),
  ]);
  let reviewRoute;
  await eventually(async () => {
    const catalog = await getJSON('http://' + buyerAddr, CATALOG);
    reviewRoute = catalog.find(ad => ad.publicKey === reviewerID)?.body.details?.routes?.[0];
    return reviewRoute !== undefined && catalog.some(ad => ad.publicKey === sellerID && ad.body.details?.routes?.length);
  }, 'routed seller and reviewer offers in catalog', 200);
  const frames = (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--prompt', 'Review me.', '--review-with=' + reviewerPeer, '--review-cap', '1')).split('\n').map(JSON.parse);
  assert.ok(frames.some(line => line.status === 'peer-route'));
  assert.deepEqual(frames.find(line => line.status === 'review-route'), { status: 'review-route', route: reviewRoute });
  const attestation = frames.pop(), reviewReceipt = frames.pop();
  frames.pop(); // review-route
  const receipt = frames.pop();
  assert.equal(reviewReceipt.publicKey, reviewerID);
  assert.equal(reviewReceipt.body.simulatedCharged, 1);
  assert.equal(checkAttestation({ verifier: reviewerID, seller: sellerID, receipt, attestation }).passes, false);
});

test('CLI: buy dials the route signed into an open-admission offer by default, else HTTP (#107)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-buy-default-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, deadAddr, buyerAddr] = await ports(3);
  const sellerKey = join(dir, 'seller.key'), deadKey = join(dir, 'dead.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, deadID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', deadKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr, deadPeer = deadID + '@http://' + deadAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    // Signs a route nobody listens on: the buyer must fall back to HTTP without sending the job twice.
    start(children, '--bind', deadAddr, '--key', deadKey, '--offer', '3', '--open-admission',
      '--announce-route', '/ip4/127.0.0.1/tcp/1/p2p/' + peerID(deadID)),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + deadPeer, '--no-peer-transport'),
  ]);
  await eventually(async () => {
    const catalog = await getJSON('http://' + buyerAddr, CATALOG);
    return [sellerID, deadID].every(id => catalog.some(ad => ad.publicKey === id && ad.body.details?.routes));
  }, 'routed offers in catalog', 200);
  const buy = (peer, ...extra) => cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer', peer, '--cap', '4',
    '--prompt', 'Default route.', ...extra).then(out => out.split('\n').map(JSON.parse));
  const viaRoute = await buy(sellerPeer);
  assert.match(viaRoute.find(line => line.status === 'peer-route')?.route ?? '', new RegExp('/p2p/' + peerID(sellerID) + '$'));
  assert.equal(viaRoute.at(-1).kind, 'receipt');
  assert.equal(viaRoute.at(-1).body.simulatedCharged, 3);
  assert.equal(viaRoute.filter(line => line.kind === 'chunk').map(line => line.body.text).join(''), 'mock: Default route.');
  const viaHttp = await buy(sellerPeer, '--no-peer-transport');
  assert.equal(viaHttp.some(line => line.status === 'peer-route'), false);
  assert.equal(viaHttp.at(-1).kind, 'receipt');
  const fallback = await buy(deadPeer);
  assert.equal(fallback.some(line => line.status === 'peer-route'), false);
  assert.equal(fallback.at(-1).kind, 'receipt');
  assert.equal(fallback.at(-1).publicKey, deadID);
  await assert.rejects(cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '4',
    '--prompt', 'x', '--no-peer-transport', '--peer-route', '/ip4/127.0.0.1/tcp/1/p2p/' + peerID(sellerID)), /--no-peer-transport cannot go/);
});

test('CLI: mcp buy_inference dials the route signed into the offer by default, else HTTP (#176)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { withMcp } = await import('../../support/mcp.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-mcp-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, deadAddr, buyerAddr] = await ports(3);
  const sellerKey = join(dir, 'seller.key'), deadKey = join(dir, 'dead.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, deadID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', deadKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr, deadPeer = deadID + '@http://' + deadAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    start(children, '--bind', deadAddr, '--key', deadKey, '--offer', '3', '--open-admission',
      '--announce-route', '/ip4/127.0.0.1/tcp/1/p2p/' + peerID(deadID)),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + deadPeer, '--no-peer-transport'),
  ]);
  await eventually(async () => {
    const catalog = await getJSON('http://' + buyerAddr, CATALOG);
    return [sellerID, deadID].every(id => catalog.some(ad => ad.publicKey === id && ad.body.details?.routes));
  }, 'routed offers in catalog', 200);
  const buyVia = (peer, ...extra) => withMcp({ buyerOrigin: 'http://' + buyerAddr, buyerKey, sellerPeer: peer }, 4, async ({ rpc }) => {
    await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    const out = (await rpc('tools/call', { name: 'buy_inference', arguments: { prompt: 'MCP route.' } })).result;
    assert.equal(out.isError, false, out.content[0].text);
    return out.structuredContent;
  }, extra);
  const viaRoute = await buyVia(sellerPeer);
  assert.match(viaRoute.route ?? '', new RegExp('/p2p/' + peerID(sellerID) + '$'));
  assert.equal(viaRoute.output, 'mock: MCP route.');
  assert.equal(viaRoute.price, 3);
  const viaHttp = await buyVia(sellerPeer, '--no-peer-transport');
  assert.equal(viaHttp.route, undefined);
  assert.equal(viaHttp.output, 'mock: MCP route.');
  // The signed route is unreachable: the buy falls back to HTTP and the seller is still paid once.
  const fallback = await buyVia(deadPeer);
  assert.equal(fallback.route, undefined);
  assert.equal(fallback.seller, deadID);
  assert.equal(fallback.output, 'mock: MCP route.');
});

test('CLI: mcp buy_service dials the route signed into a connector offer by default (#236)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { withMcp } = await import('../../support/mcp.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const wordCount = fileURLToPath(new URL('../../examples/connectors/word-count.mjs', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-mcp-service-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission', '--connector', wordCount),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  await eventually(async () => (await getJSON('http://' + buyerAddr, CATALOG)).some(ad => ad.body.details?.routes), 'routed offer', 200);
  const buyVia = (...extra) => withMcp({ buyerOrigin: 'http://' + buyerAddr, buyerKey, sellerPeer }, 4, async ({ rpc }) => {
    const out = (await rpc('tools/call', { name: 'buy_service', arguments: { service: 'text/word-count-v1', input: { text: 'a b' } } })).result;
    assert.equal(out.isError, false, out.content[0].text);
    return out.structuredContent;
  }, extra);
  const viaRoute = await buyVia();
  assert.match(viaRoute.route ?? '', new RegExp('/p2p/' + peerID(sellerID) + '$'));
  assert.deepEqual(JSON.parse(viaRoute.output), { words: 2 });
  const viaHttp = await buyVia('--no-peer-transport');
  assert.equal(viaHttp.route, undefined);
  assert.deepEqual(JSON.parse(viaHttp.output), { words: 2 });
});

test('CLI: buy-batch dials the route signed into the offer by default, else HTTP (#180)', { timeout: 60000 }, async t => {
  const { cli, cliInput, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-batch-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, deadAddr, buyerAddr] = await ports(3);
  const sellerKey = join(dir, 'seller.key'), deadKey = join(dir, 'dead.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, deadID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', deadKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr, deadPeer = deadID + '@http://' + deadAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--open-admission'),
    start(children, '--bind', deadAddr, '--key', deadKey, '--offer', '3', '--open-admission',
      '--announce-route', '/ip4/127.0.0.1/tcp/1/p2p/' + peerID(deadID)),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + deadPeer, '--no-peer-transport'),
  ]);
  await eventually(async () => {
    const catalog = await getJSON('http://' + buyerAddr, CATALOG);
    return [sellerID, deadID].every(id => catalog.some(ad => ad.publicKey === id && ad.body.details?.routes));
  }, 'routed offers in catalog', 200);
  const batch = async (peer, ...extra) => (await cliInput(JSON.stringify(['one', 'two']), 'buy-batch', '--node', 'http://' + buyerAddr,
    '--key', buyerKey, '--peer=' + peer, '--cap', '4', '--budget', '8', ...extra)).split('\n').map(JSON.parse);
  const check = (events, seller, routed) => {
    const receipts = events.filter(e => e.type === 'receipt');
    assert.deepEqual(receipts.map(r => r.envelope.publicKey), [seller, seller]);
    for (const r of receipts) {
      if (routed) assert.match(r.route ?? '', new RegExp('/p2p/' + peerID(seller) + '$'));
      else assert.equal(r.route, undefined);
    }
    assert.deepEqual(events.at(-1), { type: 'batch-summary', status: 'completed', completed: 2, requested: 2,
      confirmedSimulatedSpend: 6, uncertainCap: 0, available: 2 });
  };
  check(await batch(sellerPeer), sellerID, true);
  check(await batch(sellerPeer, '--no-peer-transport'), sellerID, false);
  // The signed route is unreachable: each job falls back to HTTP and is paid once.
  check(await batch(deadPeer), deadID, false);
});

test('CLI: digest dials the route signed into the offer by default, else HTTP (#182)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-digest-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, deadAddr, buyerAddr] = await ports(3);
  const sellerKey = join(dir, 'seller.key'), deadKey = join(dir, 'dead.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, deadID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', deadKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr, deadPeer = deadID + '@http://' + deadAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '3', '--digest-service', '--open-admission'),
    start(children, '--bind', deadAddr, '--key', deadKey, '--offer', '3', '--digest-service', '--open-admission',
      '--announce-route', '/ip4/127.0.0.1/tcp/1/p2p/' + peerID(deadID)),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + deadPeer, '--no-peer-transport'),
  ]);
  await eventually(async () => {
    const catalog = await getJSON('http://' + buyerAddr, CATALOG);
    return [sellerID, deadID].every(id => catalog.some(ad => ad.publicKey === id && ad.body.details?.routes));
  }, 'routed digest offers in catalog', 200);
  const digest = async (peer, ...extra) => (await cli('digest', '--node', 'http://' + buyerAddr, '--key', buyerKey,
    '--peer=' + peer, '--cap', '4', '--text', 'abc', ...extra)).split('\n').map(JSON.parse);
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const check = (lines, seller, routed) => {
    const status = lines.find(l => l.status === 'peer-route');
    if (routed) assert.match(status?.route ?? '', new RegExp('/p2p/' + peerID(seller) + '$'));
    else assert.equal(status, undefined);
    const receipt = lines.at(-1);
    assert.equal(receipt.publicKey, seller);
    assert.equal(receipt.body.simulatedCharged, 3);
    assert.ok(JSON.stringify(lines).includes(abc), 'output carries the SHA-256 of abc');
  };
  check(await digest(sellerPeer), sellerID, true);
  check(await digest(sellerPeer, '--no-peer-transport'), sellerID, false);
  // The signed route is unreachable: the job falls back to HTTP and is paid once.
  check(await digest(deadPeer), deadID, false);
});

test('a job lives as long as its offer allows: maxSeconds plus 5 s, never under 25 s (#184)', async () => {
  const { jobWindow, DISPATCH_MS } = await import('./transport.mjs');
  assert.equal(jobWindow({ details: {} }), DISPATCH_MS);
  assert.equal(jobWindow({ details: { maxSeconds: 5 } }), DISPATCH_MS);
  assert.equal(jobWindow({ details: { maxSeconds: 120 } }), 125000);
});

test('CLI: buy --session goes over the default libp2p route and over --peer-route (#184)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-session-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  const connector = new URL('../../examples/connectors/heartbeat.mjs', import.meta.url).pathname;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '2', '--per', 'second', '--step', '1', '--open-admission', '--connector', connector),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    route = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID && ad.body.service === 'session/heartbeat-v1')?.body.details?.routes?.[0];
    return route !== undefined;
  }, 'routed session offer in catalog', 200);
  const session = async (cap, extra) => (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', String(cap),
    '--service', 'session/heartbeat-v1', '--input', '{}', '--session', '--max-steps', '2', ...extra)).trim().split('\n').map(JSON.parse);
  for (const extra of [[], ['--peer-route', route]]) {
    // Plenty of credit: the session stops at 2 steps of 1 s, billed 2 x 2, and each signed step is printed.
    const frames = await session(100, extra);
    assert.equal(frames.some(line => line.status === 'peer-route'), extra.length === 0);
    const receipt = frames.at(-1);
    assert.equal(receipt.publicKey, sellerID);
    assert.deepEqual(receipt.body.usage, { per: 'second', quantity: 2 });
    assert.equal(receipt.body.simulatedCharged, 4);
    const steps = frames.filter(line => line.status === 'session-usage');
    assert.ok(steps.length >= 1, 'signed steps were printed');
    steps.forEach((s, i) => { assert.equal(s.step, i + 1); assert.equal(s.simulatedCharged, 2 * s.quantity); });
    // Credit for one second only: the seller stops after it.
    const short = (await session(3, extra)).at(-1);
    assert.deepEqual(short.body.usage, { per: 'second', quantity: 1 });
    assert.equal(short.body.simulatedCharged, 2);
  }
});

test('a pass=<value> line after a job is the subscription pass, never a payment (#186)', async () => {
  const { splitRequest } = await import('./transport.mjs');
  const f = fixture();
  const job = encode(f.job);
  assert.deepEqual(splitRequest(Buffer.concat([job, Buffer.from('\npass=abc_-')])), { job: f.job, pass: 'abc_-' });
  for (const bad of ['\npass=', '\npass=a=b', '\npass=' + 'a'.repeat(4097), '\npass=a b'])
    assert.throws(() => splitRequest(Buffer.concat([job, Buffer.from(bad)])), /invalid payment line|too large/);
});

test('CLI: buy --subscribe and --pass go over the default libp2p route and over --peer-route (#186)', { timeout: 90000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-pass-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  const connector = new URL('../../examples/connectors/word-count.mjs', import.meta.url).pathname;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '5', '--per', 'period', '--period', '600', '--pass-jobs', '2',
      '--open-admission', '--connector', connector),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer, '--no-peer-transport'),
  ]);
  let route;
  await eventually(async () => {
    route = (await getJSON('http://' + buyerAddr, CATALOG)).find(ad => ad.publicKey === sellerID && ad.body.service === 'text/word-count-v1')?.body.details?.routes?.[0];
    return route !== undefined;
  }, 'routed subscription offer in catalog', 200);
  const buy = async (...extra) => (await cli('buy', '--node', 'http://' + buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer,
    '--service', 'text/word-count-v1', '--input', '{"text":"one two"}', ...extra)).trim().split('\n').map(JSON.parse);
  // Without --subscribe a buyer never takes a per-period offer, over libp2p as over HTTP.
  await assert.rejects(buy('--cap', '10'), /subscription|no live, trusted/);
  for (const [name, extra] of [['default', []], ['route', ['--peer-route', route]]]) {
    const file = join(dir, name + '-pass.json');
    const bought = await buy('--cap', '10', '--subscribe', '--pass-out', file, ...extra);
    assert.equal(bought.some(line => line.status === 'peer-route'), name === 'default');
    assert.equal(bought.at(-1).body.simulatedCharged, 5);
    assert.ok(bought.some(line => line.status === 'pass-saved'));
    const pass = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(pass.body.buyer, buyerID);
    // The pass covers two zero-cap jobs over the same transport, then the seller refuses it.
    for (let i = 0; i < 2; i++) {
      const used = await buy('--cap', '0', '--pass', file, ...extra);
      assert.equal(used.some(line => line.status === 'peer-route'), name === 'default');
      assert.deepEqual(used.at(-1).body.usage.quantity, 0);
      assert.equal(used.at(-1).body.simulatedCharged, 0);
    }
    await assert.rejects(buy('--cap', '0', '--pass', file, ...extra), /pass_exhausted/);
  }
  // --no-peer-transport keeps the HTTP path.
  const file = join(dir, 'http-pass.json');
  const http = await buy('--cap', '10', '--subscribe', '--pass-out', file, '--no-peer-transport');
  assert.equal(http.some(line => line.status === 'peer-route'), false);
  assert.equal((await buy('--cap', '0', '--pass', file, '--no-peer-transport')).at(-1).body.simulatedCharged, 0);
});

test('serve --source-from buys each source job over the source\'s signed route, else HTTP (#197)', { timeout: 60000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-p2p-source-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const labels = ['source', 'dead', 'seller', 'deadSeller', 'plainSeller', 'buyer'];
  const binds = await ports(labels.length), r = {};
  for (const [i, label] of labels.entries()) {
    const key = join(dir, label + '.key'), id = await cli('keygen', '--out', key);
    r[label] = { key, id, bind: binds[i], origin: 'http://' + binds[i], peer: id + '@http://' + binds[i] };
  }
  const nodes = {};
  const serve = async (label, ...extra) => {
    const started = start(children, '--bind', r[label].bind, '--key', r[label].key, ...extra);
    nodes[label] = children.at(-1);
    await started;
  };
  await Promise.all([
    serve('source', '--offer', '2', '--open-admission'),
    serve('dead', '--offer', '2', '--open-admission', '--announce-route', '/ip4/127.0.0.1/tcp/1/p2p/' + peerID(r.dead.id)),
  ]);
  const { LISTINGS, getJSON } = await import('../../src/transport.mjs');
  for (const label of ['source', 'dead']) {
    await eventually(async () => (await getJSON(r[label].origin, LISTINGS)).some(ad => ad.body.details?.routes), label + ' signs routes', 200);
  }
  await Promise.all([
    serve('seller', '--offer', '4', '--peer=' + r.buyer.peer, '--source-from=' + r.source.peer, '--source-cap', '2'),
    serve('deadSeller', '--offer', '4', '--peer=' + r.buyer.peer, '--source-from=' + r.dead.peer, '--source-cap', '2'),
    serve('plainSeller', '--offer', '4', '--peer=' + r.buyer.peer, '--source-from=' + r.source.peer, '--source-cap', '2', '--no-peer-transport'),
    serve('buyer', '--peer=' + r.seller.peer, '--peer=' + r.deadSeller.peer, '--peer=' + r.plainSeller.peer, '--no-peer-transport'),
  ]);
  const buy = async label => {
    await eventually(async () => (await cli('list', '--node', r.buyer.origin)).includes(r[label].id), label + ' offer listed', 200);
    const lines = (await cli('buy', '--key', r.buyer.key, '--node', r.buyer.origin, '--peer=' + r[label].peer, '--cap', '4',
      '--prompt', 'sourced', '--no-peer-transport')).split('\n').map(JSON.parse);
    const receipt = lines.at(-1);
    assert.equal(receipt.publicKey, r[label].id);
    assert.equal(receipt.body.simulatedCharged, 4);
    assert.ok(JSON.stringify(lines).includes('mock: sourced'));
  };
  const routes = label => nodes[label].output().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } })
    .filter(line => line.status === 'source-route');
  await buy('seller');
  await eventually(() => routes('seller').length === 1, 'source-route line', 100);
  assert.match(routes('seller')[0].route, new RegExp('/p2p/' + peerID(r.source.id) + '$'));
  // An unreachable signed route and --no-peer-transport both buy from the source over HTTP.
  await buy('deadSeller');
  await buy('plainSeller');
  assert.equal(routes('deadSeller').length, 0);
  assert.equal(routes('plainSeller').length, 0);
});
