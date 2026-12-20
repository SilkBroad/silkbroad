// SPDX-License-Identifier: Apache-2.0
// #246: `serve --ollama-model` runs through @silkbroad/connector-ollama; the node has no built-in Ollama adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, cliIn, ports, startIn, stopNodes } from '../support/local-demo.mjs';

// Shaped like the package: records its arguments and answers prompts without a real Ollama daemon.
const BIN = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(new URL('./argv.json', import.meta.url), JSON.stringify(process.argv.slice(2)));
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'describe') send({ type: 'describe', service: 'inference/ollama-v1', details: { execution: 'ollama-loopback', model: arg('--model') }, meters: ['unit:token'] });
  else if (m.type === 'validate') send({ type: 'valid', id: m.id });
  else if (m.type === 'run') {
    send({ type: 'piece', id: m.id, text: 'ollama package says ' + m.input.prompt });
    send({ type: 'done', id: m.id });
  }
}
`;

test('serve --ollama-model maps its flags onto the installed connector package', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-ollama-pkg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules', '@silkbroad', 'connector-ollama');
  await mkdir(pkg, { recursive: true });
  await Promise.all([
    writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@silkbroad/connector-ollama', type: 'module',
      bin: { 'silkbroad-connector-ollama': './index.mjs' } })),
    writeFile(join(pkg, 'index.mjs'), BIN),
  ]);

  const children = [];
  t.after(() => stopNodes(children));
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [sellerID, [a]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const seller = await startIn(children, ['sh', '-c', 'cd "$0" && exec "$@"', dir], '--bind', a, '--key', sellerKey,
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--offer', '40', '--ollama-model', 'llama3.2:1b', '--ollama-port', '11500');
  assert.equal(seller.status, 'listening');
  assert.deepEqual(JSON.parse(await readFile(join(pkg, 'argv.json'), 'utf8')), ['--model', 'llama3.2:1b', '--port', '11500']);

  const origin = 'http://' + a;
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'inference/ollama-v1');
  assert.equal(offer.body.details.execution, 'ollama-loopback');
  assert.equal(offer.body.details.model, 'llama3.2:1b');
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, offer.body.terms.price, { prompt: 'hi' }));
  assert.equal(result.output, 'ollama package says hi');
});

test('serve --ollama-model without the package says where to get it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-ollama-none-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [, [a]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  await assert.rejects(cliIn(['sh', '-c', 'cd "$0" && exec "$@"', dir], 'serve', '--bind', a, '--key', sellerKey,
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--offer', '40', '--ollama-model', 'llama3.2:1b'),
  /--ollama-model needs @silkbroad\/connector-ollama: npm install @silkbroad\/connector-ollama/);
});
