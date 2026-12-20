import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { MAX_LISTING_TTL,
  canonical, checkJob, checkListing, decode, encode, envelopeID, loopback, publicID, sign, verify,
} from '../src/protocol.mjs';
import { filterOffers, makeJob } from '../src/buyer.mjs';
import { Simulation } from '../src/simulation.mjs';

const seller = generateKeyPairSync('ed25519').privateKey;
const other = generateKeyPairSync('ed25519').privateKey;
const origin = 'http://127.0.0.1:49321';
const peer = { origin, id: publicID(seller) };
function offer(now) {
  return sign('listing', {
    origin, service: 'inference/mock-v1', side: 'offer', issuedAt: now, expiresAt: now + 30,
    terms: { unit: 'simulated-credit/job', price: 4 }, details: { model: 'mock-echo', execution: 'mock' },
  }, seller);
}

test('canonical wire is stable and refuses ambiguous or unsupported encodings', () => {
  assert.equal(canonical({ b: ['🦙', 3], a: { y: true, x: null } }), '{"a":{"x":null,"y":true},"b":["🦙",3]}');
  assert.throws(() => decode(Buffer.from('{"a":1,"a":1}')), /non-canonical/);
  assert.throws(() => decode(Buffer.from('{"a":1.0}')), /non-canonical/);
  assert.throws(() => decode(Buffer.from('{"b":1,"a":1}')), /non-canonical/);
  assert.throws(() => decode(Buffer.from('{"a":9007199254740993}')), /safe integers/);
  assert.throws(() => decode(Buffer.from('{"a":"\\ud800"}')), /Unicode/);
  assert.throws(() => decode(Buffer.from([0xff])));
});

test('signed listings resist tampering, expiry, wrong peer and wrong version', () => {
  const env = offer(1000);
  assert.deepEqual(checkListing(decode(encode(env)), { now: 1000, peer }), env.body);
  assert.equal(envelopeID(env), envelopeID(decode(encode(env))));
  assert.throws(() => checkListing(env, { now: 1030, peer }), /expired/);
  assert.throws(() => checkListing(env, { now: 994, peer }), /issuedAt/);
  const longLease = sign('listing', { ...env.body, expiresAt: 1000 + MAX_LISTING_TTL + 1 }, seller);
  assert.throws(() => checkListing(longLease, { now: 1000, peer }), /expiresAt/);
  assert.throws(() => checkListing(env, { now: 1000, peer: { ...peer, id: publicID(other) } }), /unexpected signer/);
  assert.throws(() => checkListing(env, { now: 1000, peer: { ...peer, origin: 'http://127.0.0.1:1' } }), /endpoint/);
  const mutation = structuredClone(env);
  mutation.body.terms.price = 0;
  assert.throws(() => checkListing(mutation, { now: 1000, peer }), /invalid signature/);
  assert.throws(() => verify({ ...env, version: 2 }, 'listing'), /version/);
  assert.throws(() => verify({ ...env, kind: 'job' }, 'job'), /invalid signature/);
});

test('buyer local filtering fails closed for missing pins, expired offers, and price limits', () => {
  const now = Math.floor(Date.now() / 1000);
  const valid = offer(now);
  assert.deepEqual(filterOffers([valid, valid], [peer], 4), [valid]);
  assert.deepEqual(filterOffers([valid], [peer], 3), []);
  assert.deepEqual(filterOffers([valid], [], 4), []);
  assert.deepEqual(filterOffers([offer(now - 30)], [peer], 4), []);
  for (const value of [
    'http://example.com:1', 'http://127.0.0.1:1/path', 'http://localhost:1',
    'http://127.0.0.1:1@other:2', 'http://127.0.0.1:65536', 'http://127.0.0.1:0',
  ]) assert.throws(() => loopback(value));
});

test('job author binds the chosen offer, seller, expiry, and spend cap', () => {
  const ad = offer(1000);
  const job = makeJob(ad, other, 5, { prompt: 'hi' }, { now: 1000 });
  assert.equal(checkJob(job, peer.id, 1001).offerId, envelopeID(ad));
  assert.throws(() => checkJob(job, publicID(other), 1001), /wrong seller/);
  assert.throws(() => checkJob(job, peer.id, 1030), /expired/);
  assert.throws(() => checkJob({ ...job, body: { ...job.body, maxCredits: 10 } }, peer.id, 1001), /invalid signature/);
});

test('simulation binds a cap, rejects repeats, releases canceled slots, and charges once', () => {
  const sim = new Simulation({ concurrency: 1, maxSeen: 2 });
  assert.throws(() => sim.reserve('a', 20, 4, 3, 10), /price_above_cap/);
  sim.reserve('a', 20, 4, 4, 10);
  assert.throws(() => sim.reserve('a', 20, 4, 4, 11), /replay/);
  assert.throws(() => sim.reserve('b', 20, 3, 5, 11), /busy/);
  sim.cancel('a');
  assert.throws(() => sim.complete('a'), /not_pending/);
  sim.reserve('b', 20, 3, 5, 12);
  assert.equal(sim.complete('b'), 3);
  assert.throws(() => sim.complete('b'), /not_pending/);
  assert.throws(() => sim.reserve('c', 20, 3, 5, 12), /busy/);
  sim.reserve('c', 30, 3, 5, 20);
  assert.equal(sim.complete('c'), 3);
});
