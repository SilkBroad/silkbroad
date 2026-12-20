// SPDX-License-Identifier: Apache-2.0
// `serve --connector NAME` takes an installed npm package (#245), as published from SilkBroad/connectors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { isConnectorPackage, loadConnector, resolveConnectorPackage } from '../src/connectors.mjs';
import { publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, ports, startIn, stopNodes } from '../support/local-demo.mjs';

const example = fileURLToPath(new URL('../examples/connectors/word-count.mjs', import.meta.url));
// A JSON-lines word counter, shaped like @silkbroad/connector-word-count.
const BIN = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'describe') send({ type: 'describe', service: 'text/word-count-v1', details: { maxText: 2048 }, meters: ['unit:word'] });
  else if (m.type === 'validate') send(typeof m.input?.text === 'string' && m.input.text ? { type: 'valid', id: m.id } : { type: 'error', id: m.id, code: 'bad_input', message: 'expected { text }' });
  else if (m.type === 'run') {
    const words = m.input.text.split(/\\s+/).filter(Boolean).length;
    if (m.meter?.per === 'unit:word') send({ type: 'meter', id: m.id, quantity: words });
    send({ type: 'piece', id: m.id, text: JSON.stringify({ words }) });
    send({ type: 'done', id: m.id });
  }
}
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-connector-pkg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'node_modules', '@silkbroad', 'connector-word-count');
  const mod = join(dir, 'node_modules', 'word-count-module');
  await Promise.all([mkdir(bin, { recursive: true }), mkdir(mod, { recursive: true }), mkdir(join(dir, 'app', 'deep'), { recursive: true })]);
  await Promise.all([
    writeFile(join(bin, 'package.json'), JSON.stringify({ name: '@silkbroad/connector-word-count', type: 'module', bin: { 'silkbroad-connector-word-count': './index.mjs' }, exports: './index.mjs' })),
    writeFile(join(bin, 'index.mjs'), BIN),
    writeFile(join(mod, 'package.json'), JSON.stringify({ name: 'word-count-module', type: 'module', exports: { '.': { import: './main.mjs' } } })),
    copyFile(example, join(mod, 'main.mjs')),
  ]);
  return dir;
}

test('package names resolve from node_modules upwards, to a command or a module', async t => {
  const dir = await fixture(t);
  assert.equal(isConnectorPackage('@silkbroad/connector-word-count'), true);
  assert.equal(isConnectorPackage('word-count-module'), true);
  assert.equal(isConnectorPackage(example), false);
  assert.equal(isConnectorPackage('examples/connectors/word-count.mjs'), false);
  const deep = join(dir, 'app', 'deep');
  const { command } = resolveConnectorPackage('@silkbroad/connector-word-count', deep);
  assert.deepEqual(command, [process.execPath, join(dir, 'node_modules', '@silkbroad', 'connector-word-count', 'index.mjs')]);
  const { module } = resolveConnectorPackage('word-count-module', deep);
  assert.equal(module, join(dir, 'node_modules', 'word-count-module', 'main.mjs'));
  const connector = await loadConnector(module, { maxText: 9 });
  assert.deepEqual(connector.details, { maxText: 9 });
  assert.throws(() => resolveConnectorPackage('not-installed', deep), /not found/);
  await writeFile(join(dir, 'node_modules', 'word-count-module', 'package.json'), JSON.stringify({ exports: '../escape.mjs' }));
  assert.throws(() => resolveConnectorPackage('word-count-module', deep), /entry missing/);
});

test('serve --connector PACKAGE sells from an installed JSON-lines package and a module package', async t => {
  const dir = await fixture(t);
  const children = [];
  t.after(() => stopNodes(children));
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [sellerID, [a, b]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(2)]);
  const inDir = ['sh', '-c', 'cd "$0" && exec "$@"', join(dir, 'app')];
  const peer = publicID(buyer) + '@http://127.0.0.1:9';
  await startIn(children, inDir, '--bind', a, '--key', sellerKey, '--offer', '2', '--per', 'unit:word',
    '--peer', peer, '--connector', '@silkbroad/connector-word-count');
  const config = join(dir, 'config.json');
  await writeFile(config, JSON.stringify({ maxText: 64 }));
  await startIn(children, inDir, '--bind', b, '--key', sellerKey, '--offer', '2',
    '--peer', peer, '--connector', 'word-count-module', '--connector-config', config);

  const origin = 'http://' + a;
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'text/word-count-v1');
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 20, { text: 'one two three' }));
  assert.equal(result.output, '{"words":3}');
  assert.deepEqual(result.receipt.body.usage, { per: 'unit:word', quantity: 3 });

  const [moduleOffer] = await getJSON('http://' + b, LISTINGS);
  assert.equal(moduleOffer.body.details.maxText, 64);

  await assert.rejects(cli('serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '1', '--connector', 'nope-not-installed'), /not found/);
});
