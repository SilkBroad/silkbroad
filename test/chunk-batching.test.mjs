// SPDX-License-Identifier: Apache-2.0
// Sellers sign output in batches: one chunk per CHUNK_BATCH_MS or per MAX_CHUNK bytes (#63).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { MAX_CHUNK, MAX_OUTPUT_FRAMES } from '../src/inference.mjs';
import { CHUNK_BATCH_MS, startNode } from '../src/node.mjs';
import { keys, publicID, string } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;

// Yields `count` one-character pieces, `gap` ms apart.
const ticker = (count, gap) => ({
  id: 'text/ticker-v1',
  details: {},
  validate(input) { keys(input, 'text'); string(input.text, 1, 64, 'text'); },
  async *stream() {
    for (let i = 0; i < count; i++) { if (gap) await sleep(gap); yield String(i % 10); }
  },
});

async function trade(t, adapter) {
  const buyer = newKey();
  const node = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price: 1, adapter, peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  const chunks = [];
  const started = Date.now();
  const result = await requestJob({ id: node.id, origin: node.origin }, offer, makeJob(offer, buyer, 1, { text: 'go' }),
    envelope => chunks.push({ at: Date.now() - started, text: envelope.body.text }));
  return { ...result, chunks };
}

test('a stream of many tiny pieces is signed in a few batched chunks and verifies', async t => {
  const count = 3 * MAX_OUTPUT_FRAMES; // more pieces than the per-stream frame limit
  const { output, chunks } = await trade(t, ticker(count, 0));
  assert.equal(output.length, count);
  assert.equal(chunks.map(c => c.text).join(''), output);
  assert.ok(chunks.length < count / 2, 'pieces were batched: ' + chunks.length + ' chunks');
  assert.ok(chunks.every(c => Buffer.byteLength(c.text) <= MAX_CHUNK));
});

test('a slow stream still delivers each piece within one batch window', async t => {
  const gap = 2 * CHUNK_BATCH_MS;
  const { output, chunks } = await trade(t, ticker(4, gap));
  assert.equal(output, '0123');
  assert.equal(chunks.length, 4, 'pieces further apart than the window are not held back');
  for (let i = 1; i < chunks.length; i++) assert.ok(chunks[i].at - chunks[i - 1].at < gap + CHUNK_BATCH_MS);
});

test('a fast stream signs at most one chunk per window after the first', async t => {
  const { chunks } = await trade(t, ticker(60, 10)); // ~600 ms of output
  assert.ok(chunks.length >= 3 && chunks.length <= 12, chunks.length + ' chunks for ~600 ms');
});
