// SPDX-License-Identifier: Apache-2.0
// Live paid byte tunnel (#106): a local seller sells a metered net/tunnel-v1 offer over libp2p, the buyer runs
// `silkbroad tunnel --pay-deposit`, one HTTP request goes through its CONNECT proxy, and (with --rpc) the run waits
// until the seller has settled the deposit on chain and finalized it.
//
//   node live-tunnel.mjs --wallets DIR --journal FILE [--deposit 20000] [--rpc URL --rpc2 URL] [--timeout-min 45]
//
// Needs integration/peer-transport installed (npm ci there). DIR holds buyer.evmkey and seller.evmkey (test-only
// wallets). Without --rpc nothing goes on chain: the run stops once the tunnel is delivered and the deposit journaled.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PaymentJournal } from './exact.mjs';

const { values: o } = parseArgs({ options: {
  wallets: { type: 'string' }, journal: { type: 'string' }, deposit: { type: 'string', default: '20000' },
  rpc: { type: 'string' }, rpc2: { type: 'string' }, token: { type: 'string', default: '0x4ed1ff679e295d36af42a40087878bce203062ac' },
  'timeout-min': { type: 'string', default: '45' },
} });
if (!o.wallets || !o.journal) throw new Error('usage: live-tunnel.mjs --wallets DIR --journal FILE [--deposit ATOMS] [--rpc URL --rpc2 URL]');
if (!/^[1-9][0-9]{0,8}$/.test(o.deposit)) throw new Error('--deposit must be 1-999999999 atoms');

const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
const BODY = 'paid bytes through a SilkBroad tunnel\n'.repeat(64);
const pay = ['--pay', 'base-sepolia', '--pay-token', o.token];
const rpc = o.rpc ? ['--pay-rpc', o.rpc, ...(o.rpc2 ? ['--pay-rpc2', o.rpc2] : [])] : [];
const rows = () => { const j = new PaymentJournal(o.journal); try { return j.all(); } finally { j.close(); } };
const log = data => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }));
const lines = child => child.output().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });

// One CONNECT through the buyer's proxy, one plain HTTP GET inside it; resolves with the bytes after the 200.
function getThroughProxy(proxyPort, destination) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let data = Buffer.alloc(0), tunnelled = false;
    socket.on('connect', () => socket.write(`CONNECT ${destination} HTTP/1.1\r\nHost: ${destination}\r\n\r\n`));
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      if (!tunnelled && data.includes('\r\n\r\n')) {
        if (!/^HTTP\/1\.1 200/.test(data.toString())) return reject(new Error('proxy refused: ' + data.toString().split('\r\n')[0]));
        tunnelled = true;
        data = data.subarray(data.indexOf('\r\n\r\n') + 4);
        socket.write(`GET / HTTP/1.1\r\nHost: ${destination}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('end', () => resolve(data.toString()));
    socket.on('error', reject);
  });
}

const stub = http.createServer((req, res) => { res.setHeader('connection', 'close'); res.end(BODY); });
await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
const destination = '127.0.0.1:' + stub.address().port;
const dir = await mkdtemp(join(tmpdir(), 'silkbroad-live-tunnel-')), children = [];
try {
  const [sellerAddr, buyerAddr] = await ports(2);
  const sellerKey = join(dir, 'seller.key'), buyerKey = join(dir, 'buyer.key');
  const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
  const sellerPeer = sellerID + '@http://' + sellerAddr;
  await Promise.all([
    start(children, '--bind', sellerAddr, '--key', sellerKey, '--peer', buyerID + '@http://' + buyerAddr, '--peer-transport',
      '--peer-transport-buyer=' + buyerID, '--tunnel-allow', destination, '--tunnel-price', '1', '--tunnel-per', 'unit:kib',
      ...pay, '--pay-wallet', join(o.wallets, 'seller.evmkey'), '--pay-journal', o.journal, '--pay-deposit-max', o.deposit, ...rpc),
    start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer=' + sellerPeer),
  ]);
  const status = await eventually(() => lines(children[0]).find(line => line.status === 'peer-transport'), 'peer route printed', 200);
  const { CATALOG, getJSON } = await import('../../src/transport.mjs');
  await eventually(async () => (await getJSON('http://' + buyerAddr, CATALOG)).some(ad => ad.body.service === 'net/tunnel-v1'), 'tunnel offer in catalog', 200);
  const buyer = spawn(process.execPath, [fileURLToPath(new URL('../../src/cli.mjs', import.meta.url)), 'tunnel', '--node', 'http://' + buyerAddr,
    '--key', buyerKey, '--peer=' + sellerPeer, '--peer-route', status.route, '--cap', '50',
    ...pay, '--pay-wallet', join(o.wallets, 'buyer.evmkey'), '--pay-deposit', o.deposit, '--pay-credit', join(dir, 'credit.json')],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(buyer);
  let out = '', errors = '';
  buyer.stdout.on('data', b => { out += b; });
  buyer.stderr.on('data', b => { errors += b; });
  buyer.output = () => out;
  const proxy = await eventually(() => lines(buyer).find(line => line.status === 'tunnel-proxy'), 'tunnel proxy started', 200)
    .catch(error => { throw new Error(error.message + ': ' + errors); });
  const response = await getThroughProxy(Number(proxy.proxy.split(':').pop()), destination);
  if (!response.endsWith(BODY)) throw new Error('tunnel did not carry the response');
  const receipt = await eventually(() => lines(buyer).find(line => line.status === 'tunnel-receipt' || line.status === 'tunnel-error'), 'tunnel receipt', 200);
  if (receipt.status !== 'tunnel-receipt') throw new Error('tunnel failed: ' + receipt.message);
  log({ tunnel: { up: receipt.up, down: receipt.down, usage: receipt.usage, charged: receipt.charged } });
  const deadline = Date.now() + Number(o['timeout-min']) * 60_000;
  const want = rpc.length ? 'finalized' : 'delivered';
  for (;;) {
    const r = rows().map(x => ({ atoms: x.atoms, state: x.state, tx: x.tx_hash ?? null, block: x.block_number ?? null }));
    log({ payments: r });
    if (r.length && r.every(x => x.state === want)) break;
    if (Date.now() > deadline) throw new Error('payment not ' + want + ' in time');
    await new Promise(res => setTimeout(res, rpc.length ? 30_000 : 500));
  }
} finally {
  await stopNodes(children);
  stub.close();
  await rm(dir, { recursive: true, force: true });
}
