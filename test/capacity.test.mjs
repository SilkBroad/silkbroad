// SPDX-License-Identifier: Apache-2.0
// Seller capacity (#286, spec listings.md#capacity): an offer states how many jobs the seller runs at once and how
// many more units it sells; the seller never sells more, answers 429 sold_out, and re-signs the offer on change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { filterOffers, makeJob, requestJob } from '../src/buyer.mjs';
import { CAPACITY_RESIGN, startNode } from '../src/node.mjs';
import { checkCapacity, checkListing, keys, publicID, sign, soldOut, string } from '../src/protocol.mjs';
import { exchange, getJSON, LISTINGS, LOCAL_CAPACITY } from '../src/transport.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;

// Yields `n` pieces, reporting one `unit:call` per piece when metered; fails instead when `fail` is set.
const counter = (n, { fail = false } = {}) => ({
  id: 'text/count-v1',
  details: {},
  validate(input) { keys(input, 'text'); string(input.text, 1, 64, 'text'); },
  async *stream(input, signal, meter) {
    if (fail) throw new Error('backend down');
    for (let i = 0; i < n; i++) {
      await sleep(2, undefined, { signal });
      if (meter?.per === 'unit:call') meter.add(1);
      yield 'ab';
    }
  },
});

async function seller(t, { adapter = counter(1), price = 1, per, capacity, maxConcurrent } = {}) {
  const buyer = newKey();
  const node = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price, per, adapter, capacity,
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => node.stop());
  const peer = { id: node.id, origin: node.origin };
  const offer = async () => (await getJSON(node.origin, LISTINGS))[0];
  const buy = async (cap = 100) => { const ad = await offer(); return requestJob(peer, ad, makeJob(ad, buyer, cap, { text: 'go' })); };
  const local = async payload => {
    const response = await exchange(node.origin, LOCAL_CAPACITY, payload === undefined ? {} : { method: 'POST', payload });
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(response)).toString());
    return { status: response.statusCode, body };
  };
  return { node, peer, offer, buy, local };
}

test('capacity shape: concurrent and/or available, only on offers', () => {
  assert.deepEqual(checkCapacity({ concurrent: 8, available: 0 }), { concurrent: 8, available: 0 });
  assert.deepEqual(checkCapacity({ available: 1e15 }), { available: 1e15 });
  for (const bad of [{}, { concurrent: 0 }, { concurrent: 1025 }, { available: -1 }, { available: 1.5 }, { available: 1e15 + 1 }, { other: 1 }, [], null]) {
    assert.throws(() => checkCapacity(bad), JSON.stringify(bad));
  }
  const key = newKey();
  const now = Math.floor(Date.now() / 1000);
  const listing = (side, details) => sign('listing', { side, service: 'text/count-v1', origin: 'http://127.0.0.1:1',
    terms: side === 'offer' ? { unit: 'simulated-credit/job', price: 1 } : { unit: 'simulated-credit/job', indicativeMax: 1 },
    details, issuedAt: now, expiresAt: now + 60 }, key);
  assert.equal(soldOut(checkListing(listing('offer', { capacity: { available: 0 } }))), true);
  assert.equal(soldOut(checkListing(listing('offer', { capacity: { concurrent: 2 } }))), false);
  assert.throws(() => checkListing(listing('offer', { capacity: { available: 'many' } })));
  assert.throws(() => checkListing(listing('bid', { capacity: { available: 1 } })));
});

test('a seller without --capacity states none', async t => {
  const { offer } = await seller(t);
  assert.equal((await offer()).body.details.capacity, undefined);
});

test('a fixed-price offer sells at most `available` jobs, then 429 sold_out, and buyers skip it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { peer, offer, buy, local } = await seller(t, { capacity: { available: 2 }, maxConcurrent: 3 });
  assert.deepEqual((await offer()).body.details.capacity, { concurrent: 3, available: 2 });
  await buy();
  await buy();
  await assert.rejects(buy(), /429.*sold_out/);
  assert.deepEqual((await local()).body, { advertised: true, concurrent: 3, available: 0, running: 0 });
  // The offer is re-signed with the new count once the throttle allows.
  t.mock.timers.tick((CAPACITY_RESIGN + 1) * 1000);
  const ad = await offer();
  assert.deepEqual(ad.body.details.capacity, { concurrent: 3, available: 0 });
  assert.deepEqual(filterOffers([ad], [peer], 100, { service: 'text/count-v1' }), []);
});

test('a metered job uses only what is left and gives back what it did not use', async t => {
  const { buy, local } = await seller(t, { adapter: counter(5), per: 'unit:call', capacity: { available: 7 } });
  // The connector would count 5 calls; 5 of 7 are left after the first job.
  assert.equal((await buy()).receipt.body.usage.quantity, 5);
  assert.equal((await local()).body.available, 2);
  // Only 2 are left: the meter stops there and the receipt bills 2.
  const { receipt } = await buy();
  assert.deepEqual([receipt.body.usage.quantity, receipt.body.simulatedCharged], [2, 2]);
  await assert.rejects(buy(), /429.*sold_out/);
});

test('a failed job uses no capacity', async t => {
  const { buy, local } = await seller(t, { adapter: counter(1, { fail: true }), capacity: { available: 1 } });
  await assert.rejects(buy());
  assert.equal((await local()).body.available, 1);
});

test('the operator changes capacity while running and the offer is re-signed at once', async t => {
  const { offer, buy, local } = await seller(t, { capacity: { available: 0 } });
  await assert.rejects(buy(), /429.*sold_out/);
  assert.deepEqual((await local({ available: 1, concurrent: 9 })).body, { advertised: true, concurrent: 9, available: 1, running: 0 });
  assert.deepEqual((await offer()).body.details.capacity, { concurrent: 9, available: 1 });
  await buy();
  // null lifts the stock limit; the offer then states only concurrency.
  await local({ available: null });
  assert.deepEqual((await offer()).body.details.capacity, { concurrent: 9 });
  await buy();
  for (const bad of [{}, { available: -1 }, { concurrent: 0 }, { other: 1 }]) assert.equal((await local(bad)).status, 400);
});

test('capacity { } advertises only concurrency, and a seller without it can start advertising', async t => {
  const a = await seller(t, { capacity: {}, maxConcurrent: 2 });
  assert.deepEqual((await a.offer()).body.details.capacity, { concurrent: 2 });
  const b = await seller(t);
  await b.local({ available: 3 });
  assert.deepEqual((await b.offer()).body.details.capacity, { concurrent: 4, available: 3 });
});
