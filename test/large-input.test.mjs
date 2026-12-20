// SPDX-License-Identifier: Apache-2.0
// Big job inputs travel beside the signed job, bound by its inputHash (#63).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { INLINE_INPUT, jobPayload, makeJob, requestJob } from '../src/buyer.mjs';
import { startNode } from '../src/node.mjs';
import { encode, inputHash, keys, MAX_INPUT, MAX_MESSAGE, publicID, sha256, sign, string } from '../src/protocol.mjs';
import { exchange, getJSON, JOBS, LISTINGS, readJSON } from '../src/transport.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;

// A service whose input may be large: it answers with the input's length and hash.
const sizer = {
  id: 'text/size-v1',
  details: { algorithm: 'sha256' },
  validate(input) { keys(input, 'text'); string(input.text, 1, MAX_INPUT - 32, 'text'); },
  async *stream(input) {
    const bytes = Buffer.from(input.text);
    yield String(bytes.length) + ' ';
    yield sha256(bytes);
  },
};

async function seller(t) {
  const buyer = newKey();
  const node = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price: 1, adapter: sizer, peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  return { node, buyer, offer, peer: { id: node.id, origin: node.origin } };
}

async function post(origin, payload) {
  const res = await exchange(origin, JOBS, { method: 'POST', payload });
  if (res.statusCode !== 200) return { status: res.statusCode, error: (await readJSON(res)).error };
  res.resume();
  return { status: 200 };
}

test('a 100 KB input is bought with a small signed job and verified end to end', async t => {
  const { buyer, offer, peer } = await seller(t);
  const text = 'x'.repeat(100 * 1024);
  const job = makeJob(offer, buyer, 1, { text });
  assert.equal(job.body.input, undefined);
  assert.equal(job.body.inputHash, inputHash({ text }));
  assert.ok(encode(job).length < 1024, 'signed job stays small');
  const { output, receipt } = await requestJob(peer, offer, job);
  assert.equal(output, '102400 ' + sha256(Buffer.from(text)));
  assert.equal(receipt.body.simulatedCharged, 1);
});

test('small inputs stay inline in the signed job', async t => {
  const { buyer, offer, peer } = await seller(t);
  const job = makeJob(offer, buyer, 1, { text: 'abc' });
  assert.deepEqual(job.body.input, { text: 'abc' });
  assert.equal(jobPayload(job), job);
  assert.equal((await requestJob(peer, offer, job)).output, '3 ' + sha256(Buffer.from('abc')));
  assert.ok(encode(makeJob(offer, buyer, 1, { text: 'y'.repeat(INLINE_INPUT - 20) })).length <= MAX_MESSAGE);
});

test('the seller refuses a detached input that does not match the signed hash', async t => {
  const { node, buyer, offer } = await seller(t);
  const job = makeJob(offer, buyer, 1, { text: 'a'.repeat(10_000) });
  assert.deepEqual(await post(node.origin, { job, input: { text: 'b'.repeat(10_000) } }), { status: 400, error: 'invalid_job' });
  assert.deepEqual(await post(node.origin, job), { status: 400, error: 'invalid_job' });
  const inline = makeJob(offer, buyer, 1, { text: 'small' });
  assert.deepEqual(await post(node.origin, { job: inline, input: { text: 'small' } }), { status: 400, error: 'invalid_job' });
  // A signed job may not carry both an inline input and a hash.
  const both = sign('job', { ...inline.body, inputHash: inputHash({ text: 'small' }) }, buyer);
  assert.deepEqual(await post(node.origin, both), { status: 400, error: 'invalid_job' });
  assert.deepEqual(await post(node.origin, jobPayload(job)), { status: 200 });
});

test('inputs above the protocol ceiling are refused before signing', async t => {
  const { buyer, offer } = await seller(t);
  assert.throws(() => makeJob(offer, buyer, 1, { text: 'z'.repeat(MAX_INPUT) }), /exceeds/);
});
