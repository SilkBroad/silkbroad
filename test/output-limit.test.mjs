// SPDX-License-Identifier: Apache-2.0
// Per-offer output limits (#63): an offer may reply with up to 64 KiB; offers that state none keep 4 KB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { makeJob, jobPayload, verifyJobResponse } from '../src/buyer.mjs';
import { MAX_OUTPUT, mock } from '../src/inference.mjs';
import { MAX_OUTPUT_CEILING, mockUpTo, outputLimit, outputTokens } from '../src/limits.mjs';
import { startNode } from '../src/node.mjs';
import { offerPrice, parseRates } from '../src/upstream-pricing.mjs';
import { publicID, verify } from '../src/protocol.mjs';
import { exchange, getJSON, JOBS, LISTINGS } from '../src/transport.mjs';
import { cli, cliInput, eventually, withNodes } from '../support/local-demo.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;

test('output limit defaults to 4 KB and is capped at 64 KiB', () => {
  assert.equal(outputLimit({}), MAX_OUTPUT);
  assert.equal(outputLimit({ maxOutputBytes: 20000 }), 20000);
  assert.equal(MAX_OUTPUT_CEILING, 65536);
  assert.throws(() => outputLimit({ maxOutputBytes: MAX_OUTPUT_CEILING + 1 }));
  assert.throws(() => outputLimit({ maxOutputBytes: 0 }));
  assert.equal(outputTokens(), 128);
  assert.equal(outputTokens(MAX_OUTPUT_CEILING), 2048);
  assert.deepEqual(mockUpTo(undefined, MAX_OUTPUT).details, { model: 'mock-echo', execution: 'mock' });
});

test('a larger output limit raises the upstream worst-case price', () => {
  const rates = parseRates('100000,400000');
  assert.equal(offerPrice(rates, 0, undefined, MAX_OUTPUT), offerPrice(rates, 0));
  assert.equal(offerPrice(rates, 0, undefined, 65536), Math.ceil(((512 + 32) * 100000 + 2048 * 400000) / 1e6));
});

async function sellerWith(t, adapter, buyer) {
  const node = await startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, adapter,
    peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }] });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  return { node, offer };
}

// An adapter that claims a small limit but streams past it.
const overrun = limit => ({
  id: mock.id, details: { ...mock.details, maxOutputBytes: limit }, validate: mock.validate,
  async *stream() { for (let i = 0; i < 8; i++) yield 'x'.repeat(200); },
});

test('a seller cuts a reply that runs past its offer limit, so no receipt is signed', async t => {
  const buyer = newKey();
  const { node, offer } = await sellerWith(t, overrun(1000), buyer);
  assert.equal(offer.body.details.maxOutputBytes, 1000);
  const job = makeJob(offer, buyer, 1, { prompt: 'hi' });
  const response = await exchange(node.origin, JOBS, { method: 'POST', payload: jobPayload(job) });
  await assert.rejects(verifyJobResponse(response, { id: offer.author, origin: node.origin }, offer, job));
});

test('serve --max-output-bytes: a 20 KB reply is bought and verified', async () => {
  await withNodes(async n => {
    const offer = await eventually(async () =>
      JSON.parse(await cli('list', '--node', n.buyerOrigin)).find(ad => ad.body.side === 'offer'), 'offer');
    assert.equal(offer.body.details.maxOutputBytes, 20000);
    const buy = ['buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer, '--cap', '4', '--prompt-stdin'];
    const prompt = 'é'.repeat(15000); // 30 KB: the echo is cut to fit 20,000 bytes
    const frames = (await cliInput(prompt, ...buy)).trim().split('\n').map(JSON.parse);
    const receipt = verify(frames.pop(), 'receipt', n.sellerID);
    assert.ok(receipt.seq > 16);
    const output = frames.map(f => verify(f, 'chunk', n.sellerID).text).join('');
    assert.ok(Buffer.byteLength(output) > MAX_OUTPUT && Buffer.byteLength(output) <= 20000);
    assert.ok(output.startsWith('mock: 30000 bytes: ' + 'é'.repeat(32) + '\n' + 'é'.repeat(100)));
  }, { sellerArgs: ['--max-prompt-bytes', '40000', '--max-output-bytes', '20000'] });
});

test('--max-output-bytes is checked and refused for services that keep the default limit', async () => {
  await assert.rejects(cli('serve', '--key', '/dev/null', '--offer', '1', '--digest-service', '--max-output-bytes', '1000'), /mock model or --upstream-openai only/);
  await assert.rejects(cli('serve', '--key', '/dev/null', '--offer', '1', '--max-output-bytes', String(MAX_OUTPUT_CEILING + 1)), /invalid --max-output-bytes/);
});
