// SPDX-License-Identifier: Apache-2.0
// Per-offer prompt limits (#63): an offer may take prompts up to 1 MB; offers that state none keep 512 bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { makeJob, jobPayload } from '../src/buyer.mjs';
import { MAX_PROMPT } from '../src/inference.mjs';
import { MAX_PROMPT_CEILING, mockUpTo, promptLimit } from '../src/limits.mjs';
import { startNode } from '../src/node.mjs';
import { offerPrice, parseRates } from '../src/upstream-pricing.mjs';
import { MAX_INPUT, publicID, verify } from '../src/protocol.mjs';
import { exchange, getJSON, JOBS, LISTINGS, readJSON } from '../src/transport.mjs';
import { cli, cliInput, eventually, withNodes } from '../support/local-demo.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;

test('prompt limit defaults to 512 bytes and is capped at the 1 MB job input', () => {
  assert.equal(promptLimit({}), MAX_PROMPT);
  assert.equal(promptLimit({ maxPromptBytes: 102400 }), 102400);
  assert.ok(MAX_PROMPT_CEILING < MAX_INPUT);
  assert.throws(() => promptLimit({ maxPromptBytes: MAX_PROMPT_CEILING + 1 }));
  assert.throws(() => promptLimit({ maxPromptBytes: 0 }));
  assert.deepEqual(mockUpTo(MAX_PROMPT).details, { model: 'mock-echo', execution: 'mock' });
  assert.throws(() => mockUpTo(1000).validate({ prompt: 'x'.repeat(1001) }));
  mockUpTo(1000).validate({ prompt: 'x'.repeat(1000) });
});

test('a larger prompt limit raises the upstream worst-case price', () => {
  const rates = parseRates('100000,400000');
  assert.equal(offerPrice(rates, 0), 106);
  // 100 KB of prompt tokens at 0.1 atom each, plus the same 128-token reply.
  assert.equal(offerPrice(rates, 0, 102400), Math.ceil(((102400 + 32) * 100000 + 128 * 400000) / 1e6));
});

test('a seller without a stated limit refuses a prompt over 512 bytes', async t => {
  const buyer = newKey();
  const node = await startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }] });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  assert.equal(offer.body.details.maxPromptBytes, undefined);
  const job = makeJob(offer, buyer, 1, { prompt: 'x'.repeat(MAX_PROMPT + 1) });
  const response = await exchange(node.origin, JOBS, { method: 'POST', payload: jobPayload(job) });
  assert.equal(response.statusCode, 400);
  assert.equal((await readJSON(response)).error, 'invalid_service_input');
});

test('serve --max-prompt-bytes: a 100 KB prompt is bought and verified; larger prompts find no offer', async () => {
  await withNodes(async n => {
    const offer = await eventually(async () =>
      JSON.parse(await cli('list', '--node', n.buyerOrigin)).find(ad => ad.body.side === 'offer'), 'offer');
    assert.equal(offer.body.details.maxPromptBytes, 102400);
    const buy = ['buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer, '--cap', '4', '--prompt-stdin'];
    const prompt = 'é'.repeat(51200);
    const frames = (await cliInput(prompt, ...buy)).trim().split('\n').map(JSON.parse);
    const receipt = verify(frames.pop(), 'receipt', n.sellerID);
    assert.equal(receipt.simulatedCharged, 3);
    assert.equal(frames.map(f => verify(f, 'chunk', n.sellerID).text).join(''), 'mock: 102400 bytes: ' + 'é'.repeat(32));
    await assert.rejects(cliInput('x'.repeat(102401), ...buy), /no live, trusted mock offer/);
  }, { sellerArgs: ['--max-prompt-bytes', '102400'] });
});

test('--max-prompt-bytes is refused for services that keep the default limit', async () => {
  await assert.rejects(cli('serve', '--key', '/dev/null', '--offer', '1', '--digest-service', '--max-prompt-bytes', '1000'), /mock model or --upstream-openai only/);
  await assert.rejects(cli('serve', '--key', '/dev/null', '--offer', '1', '--max-prompt-bytes', String(MAX_PROMPT_CEILING + 1)), /invalid --max-prompt-bytes/);
});
