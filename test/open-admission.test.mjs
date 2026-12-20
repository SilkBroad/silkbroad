// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { startNode } from '../src/node.mjs';
import { RateLimiter } from '../src/simulation.mjs';
import { exchange, getJSON, JOBS, LISTINGS, readJSON } from '../src/transport.mjs';
import { envelopeID, publicID, verify } from '../src/protocol.mjs';

const run = promisify(execFile);
const newKey = () => generateKeyPairSync('ed25519').privateKey;

// Stands in for the EIP-3009 hook: accepts each job's own token once.
function fakePayment() {
  const paid = new Set();
  return {
    paid,
    details: { scheme: 'exact-eip3009', chainId: 84532, token: '0x4ed1ff679e295d36af42a40087878bce203062ac', payTo: '0x00000000000000000000000000000000000000aa', atomsPerCredit: 1000 },
    async authorize({ jobId, header }) {
      if (header !== 'ok:' + jobId || paid.has(jobId)) throw new Error('bad payment');
      paid.add(jobId);
    },
    async delivered() {},
  };
}
const pay = async (offer, job) => 'ok:' + envelopeID(job);

async function postJob(seller, job, headers = {}) {
  const res = await exchange(seller.origin, JOBS, { method: 'POST', payload: job, headers });
  if (res.statusCode !== 200) return { status: res.statusCode, error: (await readJSON(res)).error };
  res.resume();
  return { status: 200 };
}

test('pinned-only seller still refuses an unknown buyer', async t => {
  const seller = await startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [] });
  t.after(() => seller.stop());
  const [offer] = await getJSON(seller.origin, LISTINGS);
  assert.deepEqual(await postJob(seller, makeJob(offer, newKey(), 1, { prompt: 'x' })), { status: 403, error: 'unknown_buyer' });
});

test('open admission: 1,000 distinct unpinned keys each complete one paid job', async t => {
  const payment = fakePayment();
  const seller = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price: 2, payment, peers: [],
    openAdmission: true, maxConcurrent: 64, ipRate: 100_000, // every buyer here shares 127.0.0.1
  });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  const buyers = Array.from({ length: 1000 }, newKey);
  let done = 0;
  for (let i = 0; i < buyers.length; i += 50) {
    await Promise.all(buyers.slice(i, i + 50).map(async (key, j) => {
      const { output, receipt } = await requestJob(peer, offer, makeJob(offer, key, 2, { prompt: 'b' + (i + j) }), undefined, undefined, pay);
      assert.match(output, new RegExp('b' + (i + j)));
      assert.equal(verify(receipt, 'receipt', seller.id).settlement, 'exact-eip3009');
      done += 1;
    }));
  }
  assert.equal(done, 1000);
  assert.equal(payment.paid.size, 1000);
  // Unpaid jobs from strangers still do nothing.
  assert.deepEqual(await postJob(seller, makeJob(offer, newKey(), 2, { prompt: 'x' })), { status: 402, error: 'payment_required' });
});

test('open admission: a flooding key gets 429 while other keys continue', async t => {
  const seller = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [], openAdmission: true, keyRate: 5, maxConcurrent: 64, ipRate: 10_000,
  });
  t.after(() => seller.stop());
  const [offer] = await getJSON(seller.origin, LISTINGS);
  const flooder = newKey();
  const results = await Promise.all(Array.from({ length: 30 }, () => postJob(seller, makeJob(offer, flooder, 1, { prompt: 'spam' }))));
  const limited = results.filter(r => r.status === 429 && r.error === 'rate_limited').length;
  assert.ok(results.filter(r => r.status === 200).length <= 6, 'flooder stays near its burst');
  assert.ok(limited >= 24, 'flooder is limited: ' + limited);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await postJob(seller, makeJob(offer, newKey(), 1, { prompt: 'ok' })), { status: 200 });
  }
});

test('open admission: per-IP limit covers listing requests too', async t => {
  const seller = await startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, peers: [], openAdmission: true, ipRate: 3 });
  t.after(() => seller.stop());
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await exchange(seller.origin, LISTINGS)).statusCode);
  assert.deepEqual(codes.slice(0, 3), [200, 200, 200]);
  assert.ok(codes.slice(3).every(c => c === 429), codes.join());
});

test('rate limiter refills over time and stays within its memory bound', () => {
  const limiter = new RateLimiter(2, 3);
  assert.equal(limiter.take('a', 0), true);
  assert.equal(limiter.take('a', 0), true);
  assert.equal(limiter.take('a', 0), false);
  assert.equal(limiter.take('a', 500), true);
  assert.equal(limiter.take('b', 500), true);
  assert.equal(limiter.take('c', 500), true);
  // Full: every bucket is mid-use, so a new key waits instead of growing the map.
  assert.equal(limiter.take('d', 500), false);
  assert.equal(limiter.size, 3);
  // Once buckets refill they are forgotten and new keys fit.
  assert.equal(limiter.take('d', 5000), true);
  assert.ok(limiter.size <= 3);
});

test('CLI: rate flags need --open-admission, which needs an offer', async () => {
  const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
  await assert.rejects(run(process.execPath, [cli, 'serve', '--key', 'x', '--offer', '1', '--key-rate', '5']), /--key-rate requires --open-admission/);
  await assert.rejects(run(process.execPath, [cli, 'serve', '--key', 'x', '--open-admission']), /--open-admission requires --offer/);
});
