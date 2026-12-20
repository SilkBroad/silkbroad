// SPDX-License-Identifier: Apache-2.0
// Connector contract (#101): one shape for every service; `serve --connector FILE` loads a third-party one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { checkConnector, fromAdapter, loadConnector, toAdapter } from '../src/connectors.mjs';
import { digestService } from '../src/digest-service.mjs';
import { mock } from '../src/inference.mjs';
import { publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';

const example = fileURLToPath(new URL('../examples/connectors/word-count.mjs', import.meta.url));
const base = { service: 'text/echo-v1', validate() {}, async *run(input) { yield input.text; } };

test('the contract refuses malformed connectors and fills defaults', () => {
  const c = checkConnector(base);
  assert.deepEqual([c.delivery, c.details], ['on-protocol', {}]);
  assert.throws(() => checkConnector({ ...base, service: 'Echo' }), /versioned service/);
  assert.throws(() => checkConnector({ ...base, delivery: 'carrier-pigeon' }), /delivery/);
  assert.throws(() => checkConnector({ ...base, run: undefined }), /run/);
  assert.throws(() => checkConnector({ ...base, extra: 1 }), /unknown connector field/);
  assert.throws(() => checkConnector({ ...base, details: { blob: 'x'.repeat(2000) } }), /details over/);
});

test('built-in adapters keep their shape behind the contract', async () => {
  for (const adapter of [mock, digestService]) {
    const wrapped = toAdapter(fromAdapter(adapter));
    assert.equal(wrapped.id, adapter.id);
    assert.deepEqual(wrapped.details, adapter.details);
  }
  const pieces = [];
  for await (const piece of toAdapter(fromAdapter(digestService)).stream({ text: 'hi' }, AbortSignal.timeout(1000))) pieces.push(piece);
  assert.deepEqual(pieces, [await (async () => { for await (const p of digestService.stream({ text: 'hi' }, AbortSignal.timeout(1000))) return p; })()]);
});

test('a module may export a factory that takes the connector config', async () => {
  const c = await loadConnector(example, { maxText: 10 });
  assert.equal(c.service, 'text/word-count-v1');
  assert.deepEqual(c.details, { maxText: 10 });
  assert.throws(() => c.validate({ text: 'far more than ten bytes' }));
});

test('serve --connector loads the example and a buyer buys one job from it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-connector-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const config = join(dir, 'config.json');
  await writeFile(config, JSON.stringify({ maxText: 64 }));
  const [sellerID, [addr]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const origin = 'http://' + addr;
  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '2', '--peer', publicID(buyer) + '@http://127.0.0.1:9',
    '--connector', example, '--connector-config', config);
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'text/word-count-v1');
  assert.equal(offer.body.details.maxText, 64);
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 2, { text: 'one two three' }));
  assert.equal(result.output, '{"words":3}');
  assert.equal(result.receipt.body.simulatedCharged, 2);
  await eventually(() => children[0].output().includes('"status":"connector-event"'), 'connector log line');
  assert.match(children[0].output(), /"event":"counted".*"words":3/);
  await assert.rejects(requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 2, { text: 'x'.repeat(65) })));
});

test('serve refuses --connector next to another adapter', async () => {
  await assert.rejects(cli('serve', '--key', 'k', '--bind', '127.0.0.1:0', '--offer', '1', '--connector', example, '--digest-service'),
    /only one seller adapter/);
});
