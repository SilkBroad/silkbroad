// SPDX-License-Identifier: Apache-2.0
// HTTP API connector (#102): sell calls to any HTTP endpoint per request, secrets stay with the seller,
// a failed upstream call gives no receipt and no charge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { loadConnector } from '../src/connectors.mjs';
import { publicID, verify } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, ports, start, stopNodes } from '../support/local-demo.mjs';
import { pathAllowed } from '../examples/connectors/http-api.mjs';

const example = fileURLToPath(new URL('../examples/connectors/http-api.mjs', import.meta.url));
const SECRET = 'Bearer sk-test-not-a-real-key';

// A stub upstream: /v1/items/N answers JSON when the secret header is present, /v1/broken fails.
async function stubUpstream(t) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== SECRET) { res.writeHead(401).end('no'); return; }
    if (req.url.startsWith('/api/v1/broken')) { res.writeHead(500).end('boom'); return; }
    if (req.url.startsWith('/api/v1/huge')) { res.writeHead(200).end('x'.repeat(5000)); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: req.url, note: 'é'.repeat(150) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { url: 'http://127.0.0.1:' + server.address().port + '/api', seen };
}

test('allowed paths are exact or a subtree, and inputs are checked before any call', async t => {
  assert.ok(pathAllowed('/v1/status', ['/v1/status']));
  assert.ok(!pathAllowed('/v1/status/x', ['/v1/status']));
  assert.ok(pathAllowed('/v1/items/42', ['/v1/items/*']));
  assert.ok(!pathAllowed('/v1/items/', ['/v1/items/*']));
  assert.ok(!pathAllowed('/v1/itemsX', ['/v1/items/*']));
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secrets = join(dir, 'secrets.json');
  await writeFile(secrets, JSON.stringify({ headers: { authorization: SECRET } }));
  const c = await loadConnector(example, { url: 'http://127.0.0.1:9/api', paths: ['/v1/items/*'], secretsFile: secrets });
  assert.deepEqual(c.details, { methods: ['GET'], paths: ['/v1/items/*'], maxResponseBytes: 3072 });
  assert.ok(!JSON.stringify(c.details).includes('sk-test'));
  c.validate({ method: 'GET', path: '/v1/items/42', query: { q: 'a' } });
  for (const bad of [
    { path: '/v1/other' }, { path: '/v1/items/../admin' }, { path: '/v1/items//x' }, { method: 'POST', path: '/v1/items/1' },
    { path: '/v1/items/1', body: 'x' }, { path: '/v1/items/1', query: { n: 1 } }, { path: '/v1/items/1', extra: 1 },
    { path: '/v1/items/1?x=y' },
  ]) assert.throws(() => c.validate(bad), JSON.stringify(bad));
  await assert.rejects(loadConnector(example, { url: 'http://u:p@host/', paths: ['/'] }));
  await assert.rejects(loadConnector(example, { url: 'http://host/' }), /paths/);
});

test('serve --connector http-api sells upstream calls per request; failed calls are not charged', async t => {
  const upstream = await stubUpstream(t);
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-http-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const secrets = join(dir, 'secrets.json');
  const config = join(dir, 'config.json');
  await writeFile(secrets, JSON.stringify({ headers: { authorization: SECRET } }));
  await writeFile(config, JSON.stringify({ url: upstream.url, name: 'stub', paths: ['/v1/items/*', '/v1/broken', '/v1/huge'], secretsFile: secrets }));
  const [sellerID, [addr]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const origin = 'http://' + addr;
  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '3', '--per', 'unit:request',
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--connector', example, '--connector-config', config);
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'http/api-v1');
  assert.deepEqual(offer.body.terms, { unit: 'simulated-credit', per: 'unit:request', price: 3 });
  assert.equal(offer.body.details.api, 'stub');
  assert.ok(!JSON.stringify(offer).includes('sk-test') && !JSON.stringify(offer).includes(upstream.url));
  const seller = { id: sellerID, origin };
  const buy = input => requestJob(seller, offer, makeJob(offer, buyer, 10, input));

  const { output, receipt } = await buy({ method: 'GET', path: '/v1/items/42', query: { color: 'blue' } });
  const result = JSON.parse(output);
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { url: '/api/v1/items/42?color=blue', note: 'é'.repeat(150) });
  const body = verify(receipt, 'receipt', sellerID);
  assert.deepEqual(body.usage, { per: 'unit:request', quantity: 1 });
  assert.equal(body.simulatedCharged, 3);
  assert.equal(upstream.seen.at(-1).auth, SECRET);

  // Upstream failure or oversized answer: the job fails, no receipt, nothing charged.
  await assert.rejects(buy({ path: '/v1/broken' }));
  await assert.rejects(buy({ path: '/v1/huge' }));
  // Not allowed: refused before any upstream call.
  const calls = upstream.seen.length;
  await assert.rejects(buy({ path: '/v1/admin' }), /invalid_service_input/);
  assert.equal(upstream.seen.length, calls);
  assert.ok(!children[0].output().includes('sk-test'));
  assert.match(children[0].output(), /"event":"upstream".*"status":500/);
});
