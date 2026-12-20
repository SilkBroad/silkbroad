// SPDX-License-Identifier: Apache-2.0
// Per-offer job lifetime (#63): an offer with maxSeconds lets a stream run past the 30 s default.
// The long stream lasts SILKBROAD_LONG_STREAM_S seconds (default 35; CI runs it for 300).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { MAX_OUTPUT_FRAMES } from '../src/inference.mjs';
import { startNode } from '../src/node.mjs';
import { clock, jobSeconds, keys, MAX_JOB_SECONDS, MAX_JOB_TTL, publicID, sign, string } from '../src/protocol.mjs';
import { exchange, getJSON, JOBS, LISTINGS, readJSON } from '../src/transport.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;
const SECONDS = Number(process.env.SILKBROAD_LONG_STREAM_S ?? 35);

// Yields one character every `gap` ms for `ms` milliseconds.
const slow = (ms, gap) => ({
  id: 'text/slow-v1',
  details: {},
  validate(input) { keys(input, 'text'); string(input.text, 1, 64, 'text'); },
  async *stream(input, signal) {
    for (let i = 0; i * gap < ms; i++) { await sleep(gap, undefined, { signal }); yield String(i % 10); }
  },
});

async function seller(t, adapter, maxSeconds) {
  const buyer = newKey();
  const node = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price: 1, adapter, maxSeconds,
    peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  return { buyer, node, offer, peer: { id: node.id, origin: node.origin } };
}

test('offers state maxSeconds; jobs default to 30 s and the ceiling is 10 minutes', async t => {
  assert.equal(MAX_JOB_SECONDS, 600);
  assert.equal(jobSeconds({ details: {} }), MAX_JOB_TTL);
  assert.equal(jobSeconds({ details: { maxSeconds: 300 } }), 300);
  assert.throws(() => jobSeconds({ details: { maxSeconds: 601 } }));
  await assert.rejects(startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [], maxSeconds: 601 }));
  const { buyer, offer } = await seller(t, slow(10, 5), 300);
  assert.equal(offer.body.details.maxSeconds, 300);
  const job = makeJob(offer, buyer, 1, { text: 'go' });
  assert.equal(job.body.expiresAt - job.body.issuedAt, 300);
});

test('a job living longer than the offer allows is refused', async t => {
  const { buyer, offer, peer } = await seller(t, slow(10, 5));
  const now = clock();
  const job = sign('job', { ...makeJob(offer, buyer, 1, { text: 'go' }).body, issuedAt: now, expiresAt: now + 120 }, buyer);
  const response = await exchange(peer.origin, JOBS, { method: 'POST', payload: job });
  assert.equal(response.statusCode, 400);
  assert.equal((await readJSON(response)).error, 'job_outlives_offer_limit');
});

test('a stream longer than the default job lifetime completes and verifies', { timeout: (SECONDS + 60) * 1000 }, async t => {
  const gap = Math.max(500, Math.ceil(SECONDS * 1000 / (MAX_OUTPUT_FRAMES / 2)));
  const { buyer, offer, peer } = await seller(t, slow(SECONDS * 1000, gap), SECONDS + 30);
  const started = Date.now();
  const { output, receipt } = await requestJob(peer, offer, makeJob(offer, buyer, 1, { text: 'go' }));
  const took = (Date.now() - started) / 1000;
  assert.ok(took >= SECONDS, 'stream ran ' + took + ' s');
  assert.ok(took > MAX_JOB_TTL, 'longer than the default job lifetime');
  assert.equal(output.length, Math.ceil(SECONDS * 1000 / gap));
  assert.equal(receipt.body.simulatedCharged, 1);
});
