// SPDX-License-Identifier: Apache-2.0
// Seller pricing for --upstream-cost/--margin (#246: the upstream calls run in @silkbroad/connector-openai-upstream,
// see test/upstream-package.test.mjs).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WORST_CASE, offerPrice, parseMargin, parseRates, usageCost } from '../src/upstream-pricing.mjs';
import { cli } from '../support/local-demo.mjs';

const SECRET = 'sk-fixture-upstream-key-do-not-leak';
const service = 'inference/prompt-v1';
const model = 'vendor/fixture-8b';

async function keyFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-upstream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'upstream.key');
  await writeFile(file, SECRET + '\n', { mode: 0o600 });
  return file;
}

test('offer price is worst-case upstream cost plus margin, rounded up', () => {
  const rates = parseRates('100000,400000');
  assert.deepEqual(rates, { input: 100000, output: 400000 });
  // 544 prompt tokens * 0.1 + 128 * 0.4 = 54.4 + 51.2 -> 106 atoms; +20% = 127.2 -> 128.
  assert.equal(usageCost(rates, WORST_CASE), 106);
  assert.equal(offerPrice(rates, parseMargin('20')), 128);
  assert.equal(offerPrice(rates, parseMargin('0')), 106);
  assert.equal(offerPrice(rates, parseMargin('2.5')), 109);
  assert.equal(usageCost(rates, { promptTokens: 7, completionTokens: 3 }), 2);
  for (const bad of ['1', '1,2,3', '-1,2', '1.5,2', '01,2']) assert.throws(() => parseRates(bad));
  for (const bad of ['-1', '1.234', 'x', '']) assert.throws(() => parseMargin(bad));
  assert.throws(() => offerPrice(parseRates('0,0'), 10), /outside/);
  assert.throws(() => offerPrice(parseRates('9999999999,9999999999'), 10), /outside/);
});

test('serve checks --upstream-* flags before it looks for the connector package', async t => {
  const file = await keyFile(t);
  const url = 'https://api.example.com/v1';
  await assert.rejects(cli('serve', '--key', file, '--offer', '3', '--upstream-openai', url, '--upstream-model', model), /--upstream-key-file/);
  const base = ['serve', '--key', file, '--upstream-openai', url, '--upstream-model', model, '--upstream-key-file', file];
  await assert.rejects(cli(...base, '--offer', '3', '--upstream-cost', '1,1', '--margin', '5'), /not both/);
  await assert.rejects(cli(...base, '--upstream-cost', '1,1'), /together/);
  await assert.rejects(cli('serve', '--key', file, '--offer', '3', '--upstream-cost', '1,1', '--margin', '5'), /requires --upstream-openai/);
});
