// SPDX-License-Identifier: Apache-2.0
// #246: `serve --upstream-openai` runs through @silkbroad/connector-openai-upstream; the node has no built-in adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { findConnectorPackage } from '../src/connectors.mjs';
import { publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { offerPrice, parseRates } from '../src/upstream-pricing.mjs';
import { cli, cliIn, ports, startIn, stopNodes } from '../support/local-demo.mjs';

// Shaped like the package: records its arguments, answers prompts, reports token usage.
const BIN = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(new URL('./argv.json', import.meta.url), JSON.stringify(process.argv.slice(2)));
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'describe') send({ type: 'describe', service: 'inference/prompt-v1', details: { model: arg('--model') }, meters: ['unit:token'] });
  else if (m.type === 'validate') send({ type: 'valid', id: m.id });
  else if (m.type === 'run') {
    send({ type: 'event', id: m.id, event: { event: 'upstream-usage', promptTokens: 7, completionTokens: 3 } });
    send({ type: 'piece', id: m.id, text: 'package says ' + m.input.prompt });
    send({ type: 'done', id: m.id });
  }
}
`;

test('serve --upstream-openai maps its flags onto the installed connector package', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-upstream-pkg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules', '@silkbroad', 'connector-openai-upstream');
  await mkdir(pkg, { recursive: true });
  await Promise.all([
    writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@silkbroad/connector-openai-upstream', type: 'module',
      bin: { 'silkbroad-connector-openai-upstream': './index.mjs' } })),
    writeFile(join(pkg, 'index.mjs'), BIN),
    writeFile(join(dir, 'upstream.key'), 'sk-fixture\n', { mode: 0o600 }),
  ]);
  assert.equal(findConnectorPackage('@silkbroad/connector-openai-upstream', tmpdir()), undefined);
  assert.ok(findConnectorPackage('@silkbroad/connector-openai-upstream', dir).command);

  const children = [];
  t.after(() => stopNodes(children));
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [sellerID, [a]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const seller = await startIn(children, ['sh', '-c', 'cd "$0" && exec "$@"', dir], '--bind', a, '--key', sellerKey,
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--upstream-openai', 'https://api.example.com/v1',
    '--upstream-model', 'vendor/m', '--upstream-key-file', 'upstream.key', '--max-output-bytes', '8192',
    '--upstream-cost', '1000,2000', '--margin', '200');
  assert.equal(seller.status, 'listening');
  assert.deepEqual(JSON.parse(await readFile(join(pkg, 'argv.json'), 'utf8')), ['--url', 'https://api.example.com/v1',
    '--model', 'vendor/m', '--key-file', 'upstream.key', '--max-output-bytes', '8192', '--cost', '1000,2000', '--margin', '200']);

  const origin = 'http://' + a;
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'inference/prompt-v1');
  assert.equal(offer.body.details.model, 'vendor/m');
  // The node still prices the offer from --upstream-cost and --margin, covering the larger --max-output-bytes worst case.
  assert.equal(offer.body.terms.price, offerPrice(parseRates('1000,2000'), 200, undefined, 8192));
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, offer.body.terms.price, { prompt: 'hi' }));
  assert.equal(result.output, 'package says hi');
  const node = children[0];
  const usage = node.output().split('\n').filter(Boolean).map(JSON.parse).find(e => e.event === 'upstream-usage');
  assert.deepEqual(usage, { status: 'connector-event', service: 'inference/prompt-v1', event: 'upstream-usage', promptTokens: 7, completionTokens: 3 });
});

test('serve --upstream-openai without the package says where to get it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-upstream-none-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  await writeFile(join(dir, 'upstream.key'), 'sk-fixture\n', { mode: 0o600 });
  const [, [a]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  await assert.rejects(cliIn(['sh', '-c', 'cd "$0" && exec "$@"', dir], 'serve', '--bind', a, '--key', sellerKey,
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--offer', '3', '--upstream-openai', 'https://api.example.com/v1',
    '--upstream-model', 'vendor/m', '--upstream-key-file', 'upstream.key'),
  /--upstream-openai needs @silkbroad\/connector-openai-upstream: npm install @silkbroad\/connector-openai-upstream/);
});
