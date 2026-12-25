// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createMcpServer } from '../src/mcp.mjs';
import { marketDirectory, MAX_ORIGIN_OFFERS, privateAddress, publicLookup, readMarket } from '../src/market.mjs';
import { startNode } from '../src/node.mjs';
import { clock, MAX_LISTING_TTL, publicID, sign } from '../src/protocol.mjs';
import { exchange, getJSON, MARKET, readJSON } from '../src/transport.mjs';

const run = promisify(execFile);
const newKey = () => generateKeyPairSync('ed25519').privateKey;
const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const offer = (key, origin, service = 'text/a-v1', extra = {}) => sign('listing', { side: 'offer', service, origin, details: {},
  terms: { unit: 'simulated-credit/job', price: 1 }, issuedAt: clock(), expiresAt: clock() + MAX_LISTING_TTL, ...extra }, key);
const refused = (status, message) => error => error.status === status && error.message === message;
const post = async (origin, payload) => {
  const res = await exchange(origin, MARKET, { method: 'POST', payload });
  return { status: res.statusCode, body: await readJSON(res) };
};

test('private and loopback addresses are never a public origin', async () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:a00:1', 'x']) assert.equal(privateAddress(a), true, a);
  for (const a of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.equal(privateAddress(a), false, a);
  await assert.rejects(promisify(publicLookup)('localhost', {}), /not a public address/);
  const d = marketDirectory({ read: async () => assert.fail('must not be read') });
  for (const origin of ['http://127.0.0.1:80', 'https://127.0.0.1:443', 'https://10.0.0.1:443', 'https://localhost:443', 'https://a.example', 'ftp://a.example:1', 5]) {
    await assert.rejects(d.announce({ origin }), refused(400, 'invalid_origin'), String(origin));
  }
});

test('lists only live offers signed for the announced origin, one per service, at most 16', async () => {
  const key = newKey(), other = newKey(), origin = 'https://seller.example:443';
  const forged = offer(key, origin, 'text/forged-v1');
  forged.body.terms.price = 0;
  let served = [offer(key, 'https://elsewhere.example:443', 'text/b-v1'), forged, offer(key, origin), offer(key, origin, 'text/a-v1', { terms: { unit: 'simulated-credit/job', price: 9 } }),
    offer(other, origin, 'text/bid-v1', { side: 'bid', terms: { unit: 'simulated-credit/job', indicativeMax: 1 } }), { nonsense: true }];
  const d = marketDirectory({ read: async () => served });
  const { listed } = await d.announce({ origin });
  assert.deepEqual(listed.map(l => l.service), ['text/a-v1']);
  assert.equal(d.listings()[0].body.terms.price, 1);
  assert.equal(d.listings({ service: 'text/zzz-v1' }).length, 0);
  assert.equal(d.listings({ seller: publicID(key) }).length, 1);
  served = Array.from({ length: 40 }, (_, i) => offer(key, origin, `text/s${i}-v1`));
  assert.equal((await d.announce({ origin })).listed.length, MAX_ORIGIN_OFFERS);
  // A second seller's first offer comes before the first seller's second one.
  served = [offer(other, 'https://two.example:443')];
  await d.announce({ origin: 'https://two.example:443' });
  assert.equal(d.listings()[1].publicKey, publicID(other));
  assert.equal(d.listings({ limit: 1500 }).length < 17, true);
  served = [];
  await assert.rejects(d.announce({ origin }), refused(422, 'no_live_offers'));
  assert.equal(d.size, 1);
});

test('an unreachable seller is dropped after two failed reads; the operator can refuse keys and hosts', async () => {
  const key = newKey(), origin = 'https://seller.example:443';
  let up = true, at = clock();
  const read = async () => { if (!up) throw new Error('ECONNREFUSED 10.0.0.1'); return [offer(key, origin)]; };
  const d = marketDirectory({ read, now: () => at });
  await d.announce({ origin });
  up = false;
  at += 301; await d.refresh();
  assert.equal(d.size, 1);
  await d.refresh(); // not due again yet
  assert.equal(d.size, 1);
  at += 301; await d.refresh();
  assert.equal(d.size, 0);
  await assert.rejects(d.announce({ origin }), refused(422, 'origin_not_readable'));
  up = true;
  await assert.rejects(marketDirectory({ read, deny: ['example'] }).announce({ origin }), refused(403, 'not_listed_here'));
  await assert.rejects(marketDirectory({ read, deny: [publicID(key)] }).announce({ origin }), refused(422, 'no_live_offers'));
});

test('a node is a directory only when asked to be', async t => {
  const plain = await startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [] });
  t.after(() => plain.stop());
  assert.equal((await post(plain.origin, { origin: plain.origin })).status, 404);
  const hub = await startNode({ key: newKey(), listen: '127.0.0.1:0', peers: [], gossipHub: true, market: {} });
  t.after(() => hub.stop());
  assert.deepEqual(await post(hub.origin, { origin: plain.origin, extra: 1 }), { status: 400, body: { error: 'invalid_origin' } });
  assert.equal((await post(hub.origin, { origin: plain.origin })).status, 200);
  assert.equal((await getJSON(hub.origin, MARKET)).length, 1);
  await assert.rejects(startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [], exampleInput: { wrong: 1 } }), /refuses the example input/);
});

test('a stranger announces an HTTP API with the CLI; a buyer who knows nobody finds it and buys it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'market-'));
  const children = [];
  t.after(async () => {
    for (const c of children) { c.kill(); if (c.exitCode === null) await once(c, 'exit'); }
    rmSync(dir, { recursive: true, force: true });
  });
  const api = createServer((req, res) => res.end(JSON.stringify({ temp: 21, city: new URL(req.url, 'http://x').searchParams.get('city') })));
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => api.close());
  const serve = (args, until) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'serve', ...args, '--no-peer-transport'], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; for (const line of out.split('\n').slice(0, -1)) { const e = JSON.parse(line); if (e.status === until) resolve(e); } });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', () => reject(new Error(out + err)));
  });
  const key = async name => (await run(process.execPath, [cli, 'keygen', '--out', join(dir, name)])).stdout.trim();
  await key('hub.key'); const seller = await key('seller.key'); await key('buyer.key');
  // A directory needs something of its own to serve unless it is a libp2p hub; here it also sells the mock model.
  const hub = await serve(['--key', join(dir, 'hub.key'), '--bind', '127.0.0.1:0', '--offer', '1', '--market-directory'], 'listening');
  writeFileSync(join(dir, 'api.json'), JSON.stringify({ url: `http://127.0.0.1:${api.address().port}`, paths: ['/weather'], service: 'weather/city-v1' }));
  const example = { method: 'GET', path: '/weather', query: { city: 'Lviv' } };
  const listed = await serve(['--key', join(dir, 'seller.key'), '--bind', '127.0.0.1:0', '--offer', '2', '--open-admission',
    '--connector', new URL('../examples/connectors/http-api.mjs', import.meta.url).pathname, '--connector-config', join(dir, 'api.json'),
    '--description', 'Weather by city', '--example', JSON.stringify(example), '--announce', hub.origin], 'listed');
  assert.deepEqual(listed.services, ['weather/city-v1']);

  const found = JSON.parse((await run(process.execPath, [cli, 'list', '--market', hub.origin, '--query', 'weather'])).stdout);
  assert.equal(found.length, 1);
  assert.deepEqual([found[0].seller, found[0].description, found[0].price, found[0].example_input], [seller, 'Weather by city', 2, example]);
  const buyArgs = ['buy', '--market', hub.origin, '--key', join(dir, 'buyer.key'), '--cap', '2', '--service', 'weather/city-v1', '--input', JSON.stringify(example), '--no-peer-transport'];
  const { stdout } = await run(process.execPath, [cli, ...buyArgs, '--seller=' + seller]);
  assert.match(stdout, /Lviv/);
  assert.equal(JSON.parse(stdout.trim().split('\n').at(-1)).publicKey, seller);
  await assert.rejects(run(process.execPath, [cli, ...buyArgs]), /--market and --seller KEY go together/);

  // The same over MCP, with no pinned seller at all; an unnamed seller is never bought from.
  const mcp = createMcpServer({ peers: [], key: newKey(), cap: 5, market: query => readMarket(hub.origin, query) });
  const call = async (name, args) => (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  const hits = (await call('search_market', { query: 'weather' })).structuredContent.results;
  assert.equal(hits[0].seller, seller);
  const bought = await call('buy_service', { service: hits[0].service, seller, input: hits[0].example_input });
  assert.equal(bought.isError, false, bought.content[0].text);
  assert.match(bought.structuredContent.output, /Lviv/);
  assert.equal((await call('buy_service', { service: hits[0].service, input: example })).isError, true);
});
