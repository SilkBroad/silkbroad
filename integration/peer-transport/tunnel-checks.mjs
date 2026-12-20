// SPDX-License-Identifier: Apache-2.0
// Byte tunnels (#106): a buyer fetches from a local HTTP stub through the seller over libp2p; the receipt's usage
// matches the bytes relayed, the cap stops the tunnel, and the seller dials only destinations it allows.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { offerRoutes, publicID } from '../../src/protocol.mjs';
import { peerID, startPeerTransport } from './transport.mjs';
import { spawnConnector } from '../../src/connector-process.mjs';
import { attachTunnelSeller, openTunnel, startConnectProxy, tunnelOffer } from './tunnel.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
const BODY = 'x'.repeat(5000);

async function fixture(t, { per = 'unit:kib', price = 1, allowStub = true, payment, connector } = {}) {
  const stub = http.createServer((req, res) => { res.setHeader('connection', 'close'); res.end(BODY); });
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  const destination = '127.0.0.1:' + stub.address().port;
  const sellerKey = key(), buyerKey = key(), events = [];
  const peer = { id: publicID(sellerKey), origin: 'http://127.0.0.1:8401' };
  const offer = tunnelOffer({ key: sellerKey, origin: peer.origin, price, per, payment: payment?.details });
  const sellerNode = await startPeerTransport({ key: sellerKey, allowedKeys: [publicID(buyerKey)] });
  const buyerNode = await startPeerTransport({ key: buyerKey, allowedKeys: [peer.id] });
  await attachTunnelSeller({ node: sellerNode, key: sellerKey, offers: () => [offer], buyerKeys: [publicID(buyerKey)],
    ...(connector ? { connector: await connector(destination) } : { allow: allowStub ? [destination] : ['example.com:443'] }), payment, observe: e => events.push(e) });
  const route = sellerNode.getMultiaddrs().map(String).find(a => !a.includes('/ws'));
  t.after(async () => { await buyerNode.stop(); await sellerNode.stop(); stub.close(); });
  return { destination, peer, offer, route, events, buyer: { node: buyerNode, key: buyerKey } };
}
// Raw HTTP/1.1 GET through a local CONNECT proxy; resolves with the whole response.
function getThroughProxy(proxyPort, destination) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let data = Buffer.alloc(0), tunnelled = false;
    socket.on('connect', () => socket.write(`CONNECT ${destination} HTTP/1.1\r\nHost: ${destination}\r\n\r\n`));
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      if (!tunnelled && data.includes('\r\n\r\n')) {
        assert.match(data.toString(), /^HTTP\/1\.1 200/);
        tunnelled = true;
        data = data.subarray(data.indexOf('\r\n\r\n') + 4);
        socket.write(`GET / HTTP/1.1\r\nHost: ${destination}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('end', () => resolve(data.toString()));
    socket.on('error', reject);
  });
}

test('buyer fetches through the seller; receipt usage matches the bytes relayed', async t => {
  const f = await fixture(t);
  const receipts = [];
  const proxy = await startConnectProxy({ ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 100,
    onReceipt: r => receipts.push(r) });
  t.after(proxy.close);
  const response = await getThroughProxy(proxy.port, f.destination);
  assert.match(response, /^HTTP\/1\.1 200 OK/);
  assert.ok(response.endsWith(BODY));
  for (let i = 0; i < 100 && !receipts.length; i++) await new Promise(r => setTimeout(r, 20));
  const [{ usage, up, down, receipt }] = receipts;
  assert.equal(down, Buffer.byteLength(response));
  assert.ok(up > 0);
  assert.deepEqual(usage, { per: 'unit:kib', quantity: Math.ceil((up + down) / 1024) });
  assert.equal(receipt.body.simulatedCharged, usage.quantity);
  const closed = f.events.find(e => e.event === 'tunnel-closed');
  assert.equal(closed.up + closed.down, up + down);
});

// #244: a JSON-lines tunnel connector (spec/connectors.md) decides the destinations and names the address the node
// dials; the node keeps metering and the receipt. This one maps the name "stub.test:80" to the local stub.
const nameConnector = t => async destination => {
  const code = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', line => {
  const m = JSON.parse(line);
  if (m.type === 'describe') return send({ type: 'describe', service: 'net/tunnel-v1', details: { allow: ['stub.test:80'] }, delivery: 'tunnel' });
  if (m.type === 'cancel') return;
  if (m.input.destination !== 'stub.test:80') return send({ type: 'error', id: m.id, code: 'bad_input', message: 'destination not allowed' });
  send(m.type === 'validate' ? { type: 'valid', id: m.id } : { type: 'connect', id: m.id, address: ${JSON.stringify(destination)} });
});`;
  const spawned = await spawnConnector([process.execPath, '-e', code]);
  t.after(() => spawned.close());
  return spawned.connector;
};

test('a JSON-lines tunnel connector picks the address; the receipt still matches the buyer count (#244)', async t => {
  const f = await fixture(t, { connector: nameConnector(t) });
  const tunnel = await openTunnel({ ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 100, destination: 'stub.test:80' });
  let got = Buffer.alloc(0);
  tunnel.onData(data => { got = Buffer.concat([got, data]); });
  await tunnel.write(Buffer.from('GET / HTTP/1.1\r\nHost: stub.test\r\nConnection: close\r\n\r\n'));
  const { usage, up, down } = await tunnel.done;
  assert.ok(got.toString().endsWith(BODY));
  assert.equal(down, got.length);
  assert.deepEqual(usage, { per: 'unit:kib', quantity: Math.ceil((up + down) / 1024) });
  const open = f.events.find(e => e.event === 'tunnel-open');
  assert.deepEqual([open.destination, open.address], ['stub.test:80', f.destination]);
  const refused = await openTunnel({ ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 100, destination: f.destination });
  await assert.rejects(refused.done, /bad_input: destination not allowed/);
});

test('the buyer cap stops the tunnel and the charge stays within it', async t => {
  const f = await fixture(t, { per: 'unit:byte', price: 1 });
  const tunnel = await openTunnel({ ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 1000, destination: f.destination });
  let got = 0;
  tunnel.onData(data => { got += data.length; });
  await tunnel.write(Buffer.from(`GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
  const { usage, receipt } = await tunnel.done;
  assert.equal(usage.quantity, 1000);
  assert.equal(receipt.body.simulatedCharged, 1000);
  assert.ok(got < BODY.length);
  assert.equal(f.events.find(e => e.event === 'tunnel-closed').reason, 'cap-reached');
});

test('the seller refuses destinations it does not allow', async t => {
  const f = await fixture(t, { allowStub: false });
  const tunnel = await openTunnel({ ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 100, destination: f.destination });
  await assert.rejects(tunnel.done, /destination not allowed/);
  assert.equal(f.events.some(e => e.event === 'tunnel-open'), false);
});

test('open tunnels (#193): a routed offer takes any buyer, an unrouted one only pinned buyers', async t => {
  const stub = http.createServer((req, res) => { res.setHeader('connection', 'close'); res.end(BODY); });
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  const destination = '127.0.0.1:' + stub.address().port;
  const sellerKey = key(), buyerKey = key();
  const sellerNode = await startPeerTransport({ key: sellerKey, allowedKeys: [], openJobs: true });
  const buyerNode = await startPeerTransport({ key: buyerKey, allowedKeys: [publicID(sellerKey)] });
  t.after(async () => { await buyerNode.stop(); await sellerNode.stop(); stub.close(); });
  const route = sellerNode.getMultiaddrs().map(String).find(a => !a.includes('/ws'));
  const peer = { id: publicID(sellerKey), origin: 'http://127.0.0.1:8401' };
  const routed = tunnelOffer({ key: sellerKey, origin: peer.origin, price: 1, routes: [route] });
  const plain = tunnelOffer({ key: sellerKey, origin: peer.origin, price: 1, issuedAt: routed.body.issuedAt - 1 });
  assert.deepEqual(offerRoutes(routed), [route]);
  assert.throws(() => tunnelOffer({ key: sellerKey, origin: peer.origin, price: 1, routes: [route.replace(peerID(peer.id), peerID(publicID(buyerKey)))] }), /own peer ID/);
  await attachTunnelSeller({ node: sellerNode, key: sellerKey, offers: () => [routed, plain], buyerKeys: [], open: true, allow: [destination] });
  const buyer = { node: buyerNode, key: buyerKey };
  const tunnel = await openTunnel({ ...buyer, peer, offer: routed, route, cap: 100, destination });
  await tunnel.write(Buffer.from('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
  const { usage } = await tunnel.done;
  assert.ok(usage.quantity > 0);
  const refused = await openTunnel({ ...buyer, peer, offer: plain, route, cap: 100, destination });
  await assert.rejects(refused.done, /buyer is not pinned/);
});

// An in-memory prepaid ledger: authorize holds the buyer's balance as the tunnel's limit, delivered spends the charge.
function prepaidLedger(balances) {
  const held = new Map(), log = [];
  return {
    metered: true, log,
    details: { scheme: 'exact-eip3009', chainId: 84532, token: '0x4ed1ff679e295d36af42a40087878bce203062ac',
      payTo: '0x00000000000000000000000000000000000000aa', atomsPerCredit: 1000 },
    async authorize({ job, jobId, header }) {
      assert.equal(header, 'credit:' + jobId);
      assert.ok(!held.has(jobId), 'replayed job');
      held.set(jobId, job.publicKey);
      return { limit: balances.get(job.publicKey) ?? 0 };
    },
    async delivered({ jobId, charged }) {
      const buyer = held.get(jobId);
      balances.set(buyer, balances.get(buyer) - charged);
      log.push({ jobId, charged });
    },
    async released({ jobId }) { log.push({ jobId, released: true }); },
  };
}
const pay = async (offer, job, jobId) => 'credit:' + jobId;
const REQUEST = Buffer.from('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');

test('paid tunnel: the prepaid balance lowers the cap and only the charge is spent', async t => {
  const balances = new Map(), payment = prepaidLedger(balances);
  const f = await fixture(t, { per: 'unit:byte', price: 1, payment });
  balances.set(publicID(f.buyer.key), 700);
  assert.ok(f.offer.body.details.payment);
  const outcomes = [];
  const counted = Object.assign(async (...a) => pay(...a), { outcome: (...a) => outcomes.push(a) });
  const tunnel = await openTunnel({ ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 5000, destination: f.destination, pay: counted });
  await tunnel.write(REQUEST);
  const { usage, receipt, requestHash } = await tunnel.done;
  await new Promise(resolve => setImmediate(resolve));
  // The buyer's pay method learns the charge, so a metered deposit keeps its local balance (#106).
  assert.deepEqual(outcomes, [[requestHash, true, undefined, 700]]);
  assert.equal(usage.quantity, 700);
  assert.equal(receipt.body.settlement, 'exact-eip3009');
  assert.equal(receipt.body.simulatedCharged, 700);
  assert.deepEqual(payment.log, [{ jobId: requestHash, charged: 700 }]);
  assert.equal(balances.get(publicID(f.buyer.key)), 0);
});

test('paid tunnel: refused without payment, without credit, and the buyer needs a pay method', async t => {
  const balances = new Map(), payment = prepaidLedger(balances);
  const f = await fixture(t, { per: 'unit:kib', price: 2, payment });
  const args = { ...f.buyer, peer: f.peer, offer: f.offer, route: f.route, cap: 100, destination: f.destination };
  await assert.rejects(openTunnel(args), /offer requires payment/);
  // No balance: insufficient credit, nothing dialed, the hold is released.
  const broke = await openTunnel({ ...args, pay });
  await assert.rejects(broke.done, /insufficient credit/);
  assert.equal(f.events.some(e => e.event === 'tunnel-open'), false);
  assert.deepEqual(payment.log, [{ jobId: broke.requestHash, released: true }]);
  // A bad payment value is refused before anything is dialed.
  balances.set(publicID(f.buyer.key), 50);
  const forged = await openTunnel({ ...args, pay: async () => 'forged' });
  await assert.rejects(forged.done, /invalid payment/);
  assert.equal(f.events.some(e => e.event === 'tunnel-open'), false);
  // An unpaid offer takes no pay method.
  const g = await fixture(t);
  await assert.rejects(openTunnel({ ...g.buyer, peer: g.peer, offer: g.offer, route: g.route, cap: 100, destination: g.destination, pay }),
    /offer takes no payment/);
});

test('a tunnel seller takes only a metering payment hook and a tunnel connector', async () => {
  await assert.rejects(attachTunnelSeller({ node: {}, key: key(), offers: () => [], buyerKeys: [], allow: [],
    payment: { authorize() {} } }), /metering payment hook/);
  await assert.rejects(attachTunnelSeller({ node: {}, key: key(), offers: () => [], buyerKeys: [] }), /either allow or a connector/);
  await assert.rejects(attachTunnelSeller({ node: {}, key: key(), offers: () => [], buyerKeys: [],
    connector: { service: 'text/x-v1', delivery: 'side', validate() {}, connect() {} } }), /not a net\/tunnel-v1 tunnel connector/);
  // The allow-list checks live in the proxy connector (#244), not in the node.
  const { proxyConnector } = await import('./proxy-connector.mjs');
  assert.throws(() => proxyConnector({ allow: [] }), /at least one allowed destination/);
  assert.throws(() => proxyConnector({ allow: ['nohost'] }), /invalid tunnel destination/);
  const proxy = proxyConnector({ allow: ['example.com:443'] });
  assert.equal(await proxy.connect({ destination: 'example.com:443' }), 'example.com:443');
  await assert.rejects(proxy.validate({ destination: 'example.com:80' }), /not allowed/);
});

// open (#193): the seller has an --offer with --open-admission instead of a pinned buyer, and the buyer gives no --peer-route.
// viaConnector (#244): the seller runs a JSON-lines tunnel connector (--connector-cmd) with --tunnel-price instead of --tunnel-allow.
for (const [open, viaConnector] of [[false, false], [true, false], [false, true]]) test(open
  ? 'CLI: an open-admission seller signs routes into its tunnel offer; `silkbroad tunnel` dials them by default'
  : viaConnector ? 'CLI: serve --connector-cmd TUNNEL-CONNECTOR --tunnel-price sells tunnels through that connector (#244)'
    : 'CLI: serve --tunnel-allow publishes a tunnel offer; `silkbroad tunnel` proxies through it', { timeout: 30000 }, async t => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const stub = http.createServer((req, res) => { res.setHeader('connection', 'close'); res.end(BODY); });
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  const destination = '127.0.0.1:' + stub.address().port;
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-tunnel-')), children = [];
  t.after(async () => { await stopNodes(children); stub.close(); await rm(dir, { recursive: true, force: true }); });
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  let tunnelFlags = ['--tunnel-allow', destination];
  if (viaConnector) {
    const file = join(dir, 'only-stub.mjs');
    await writeFile(file, `import { createInterface } from 'node:readline';
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.type === 'describe') return send({ type: 'describe', service: 'net/tunnel-v1', details: {}, delivery: 'tunnel' });
  if (m.type === 'cancel') return;
  if (m.input.destination !== ${JSON.stringify(destination)}) return send({ type: 'error', id: m.id, code: 'bad_input', message: 'not allowed' });
  send(m.type === 'validate' ? { type: 'valid', id: m.id } : { type: 'connect', id: m.id, address: m.input.destination });
});
`);
    tunnelFlags = ['--connector-cmd', process.execPath + ' ' + file];
  }
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--peer-transport',
      ...(open ? ['--offer', '1', '--open-admission'] : ['--peer', buyerID + '@http://' + buyerAddr, '--peer-transport-buyer=' + buyerID]),
      ...tunnelFlags, '--tunnel-price', '2', '--tunnel-per', 'unit:kib'),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer),
  ]);
  const lines = child => child.output().split('\n').filter(Boolean).map(JSON.parse);
  const status = await eventually(() => lines(children[0]).find(line => line.status === 'peer-transport'), 'peer route printed', 200);
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  await eventually(async () => (await getJSON('http://' + buyerAddr, CATALOG)).some(ad => ad.body.service === 'net/tunnel-v1' &&
    (ad.body.details.routes !== undefined) === open), 'tunnel offer in catalog', 200);
  const buyer = spawn(process.execPath, [fileURLToPath(new URL('../../src/cli.mjs', import.meta.url)), 'tunnel', '--node', 'http://' + buyerAddr,
    '--key', buyerKey, '--peer=' + sellerPeer, ...(open ? [] : ['--peer-route', status.route]), '--cap', '50'], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(buyer);
  let out = '', errors = '';
  buyer.stdout.on('data', b => { out += b; });
  buyer.stderr.on('data', b => { errors += b; });
  buyer.output = () => out;
  const proxy = await eventually(() => lines(buyer).find(line => line.status === 'tunnel-proxy'), 'tunnel proxy started', 200)
    .catch(error => { throw new Error(error.message + ': ' + errors); });
  assert.deepEqual([proxy.per, proxy.price], ['unit:kib', 2]);
  assert.deepEqual(lines(buyer).filter(line => line.status === 'peer-route').map(line => line.route), open ? [status.route] : []);
  const response = await getThroughProxy(Number(proxy.proxy.split(':')[1]), destination);
  assert.ok(response.endsWith(BODY));
  const receipt = await eventually(() => lines(buyer).find(line => line.status === 'tunnel-receipt'), 'tunnel receipt', 200);
  assert.equal(receipt.down, Buffer.byteLength(response));
  assert.deepEqual(receipt.usage, { per: 'unit:kib', quantity: Math.ceil((receipt.up + receipt.down) / 1024) });
  assert.equal(receipt.charged, 2 * receipt.usage.quantity);
  assert.equal(receipt.receipt.publicKey, sellerID);
});

test('CLI: a paid tunnel-only seller (serve --tunnel-* --pay, no --offer) takes a deposit from `silkbroad tunnel --pay-deposit`', { timeout: 60000 }, async t => {
  // Runs the live script without --rpc: nothing goes on chain, the deposit stops at 'delivered' in the seller's journal.
  const { execFile } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { randomBytes } = await import('node:crypto');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-paid-tunnel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['buyer', 'seller']) await writeFile(join(dir, name + '.evmkey'), '0x' + randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  const script = fileURLToPath(new URL('../testnet-payment/live-tunnel.mjs', import.meta.url));
  const out = await new Promise((resolve, reject) => execFile(process.execPath, [script, '--wallets', dir, '--journal', join(dir, 'seller.sqlite'),
    '--deposit', '9000'], { timeout: 55000 }, (error, stdout, stderr) => error ? reject(new Error(error.message + stderr)) : resolve(stdout)));
  const [tunnel, payments] = out.trim().split('\n').map(JSON.parse);
  assert.deepEqual(tunnel.tunnel.usage, { per: 'unit:kib', quantity: Math.ceil((tunnel.tunnel.up + tunnel.tunnel.down) / 1024) });
  assert.equal(tunnel.tunnel.charged, tunnel.tunnel.usage.quantity);
  assert.deepEqual(payments.payments, [{ atoms: 9000, state: 'delivered', tx: null, block: null }]);
});
