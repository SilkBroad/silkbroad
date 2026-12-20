// SPDX-License-Identifier: Apache-2.0
// Generic metering (#100): offers priced per job, second or named unit; the seller signs usage into the
// receipt, the charge is price x quantity and never above the buyer's signed cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { checkCharge, checkInterim, Meter, offerTerms } from '../src/metering.mjs';
import { startNode } from '../src/node.mjs';
import { checkListing, keys, publicID, sign, string, verify } from '../src/protocol.mjs';
import { checkReceipt } from '../src/verification.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;

// Yields `n` pieces of `piece`, every `gap` ms; reports one `unit:call` per piece when metered.
const counter = (n, piece = 'ab', gap = 5) => ({
  id: 'text/count-v1',
  details: {},
  validate(input) { keys(input, 'text'); string(input.text, 1, 64, 'text'); },
  async *stream(input, signal, meter) {
    for (let i = 0; i < n; i++) {
      await sleep(gap, undefined, { signal });
      if (meter?.per === 'unit:call') meter.add(1);
      yield piece;
    }
  },
});

async function seller(t, adapter, price, per) {
  const buyer = newKey();
  const node = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price, per, adapter,
    peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  return { buyer, offer, peer: { id: node.id, origin: node.origin } };
}
const buyOne = ({ buyer, offer, peer }, cap) =>
  requestJob(peer, offer, makeJob(offer, buyer, cap, { text: 'go' }));

test('listings accept metered terms and refuse unknown units', () => {
  assert.deepEqual(offerTerms(3), { unit: 'simulated-credit/job', price: 3 });
  assert.deepEqual(offerTerms(3, 'unit:token'), { unit: 'simulated-credit', per: 'unit:token', price: 3 });
  assert.throws(() => offerTerms(3, 'token'));
  assert.throws(() => offerTerms(3, 'unit:Token'));
  const key = newKey();
  const now = Math.floor(Date.now() / 1000);
  const listing = terms => sign('listing', { side: 'offer', service: 'text/count-v1', origin: 'http://127.0.0.1:1',
    terms, details: {}, issuedAt: now, expiresAt: now + 60 }, key);
  assert.equal(checkListing(listing({ unit: 'simulated-credit', per: 'second', price: 2 })).terms.per, 'second');
  assert.throws(() => checkListing(listing({ unit: 'simulated-credit', per: 'hour', price: 2 })));
  assert.throws(() => checkListing(listing({ unit: 'simulated-credit', price: 2 })));
  assert.throws(() => checkListing(listing({ unit: 'simulated-credit/job', per: 'job', price: 2 })));
});

test('the meter stops at the last affordable quantity', () => {
  const m = new Meter({ per: 'unit:token', price: 3, cap: 10 });
  assert.equal(m.add(2), true);
  assert.equal(m.add(2), false);
  assert.deepEqual([m.quantity, m.charge, m.capped], [3, 9, true]);
  const free = new Meter({ per: 'second', price: 0, cap: 0 });
  assert.equal(free.add(1000), true);
});

test('a buyer refuses a charge that is not price x quantity', () => {
  const terms = { unit: 'simulated-credit', per: 'unit:call', price: 2 };
  assert.deepEqual(checkCharge({ simulatedCharged: 6, usage: { per: 'unit:call', quantity: 3 } }, terms, 10),
    { per: 'unit:call', quantity: 3 });
  assert.throws(() => checkCharge({ simulatedCharged: 7, usage: { per: 'unit:call', quantity: 3 } }, terms, 10));
  assert.throws(() => checkCharge({ simulatedCharged: 6, usage: { per: 'unit:byte', quantity: 3 } }, terms, 10));
  assert.throws(() => checkCharge({ simulatedCharged: 12, usage: { per: 'unit:call', quantity: 6 } }, terms, 10));
  assert.throws(() => checkCharge({ simulatedCharged: 2 }, terms, 10));
  assert.throws(() => checkCharge({ simulatedCharged: 2, usage: { per: 'job', quantity: 1 } }, { unit: 'simulated-credit/job', price: 2 }, 10));
});

test('a connector meters per call and the receipt carries signed usage', async t => {
  const s = await seller(t, counter(4), 2, 'unit:call');
  assert.deepEqual(s.offer.body.terms, { unit: 'simulated-credit', per: 'unit:call', price: 2 });
  const { output, receipt } = await buyOne(s, 100);
  assert.equal(output, 'abababab');
  const body = verify(receipt, 'receipt', s.peer.id);
  assert.deepEqual(body.usage, { per: 'unit:call', quantity: 4 });
  assert.equal(body.simulatedCharged, 8);
  // Reviewers and attesters read metered receipts too.
  assert.equal(checkReceipt(receipt, s.peer.id).usage.quantity, 4);
});

test('service stops when the cap is used up, and the receipt bills only what was delivered', async t => {
  const s = await seller(t, counter(10), 2, 'unit:call');
  const { output, receipt } = await buyOne(s, 7);
  const body = verify(receipt, 'receipt', s.peer.id);
  assert.deepEqual(body.usage, { per: 'unit:call', quantity: 3 });
  assert.equal(body.simulatedCharged, 6);
  assert.equal(output, 'ababab');
});

test('the node meters bytes itself and stops before the cap', async t => {
  const s = await seller(t, counter(10, 'abc'), 1, 'unit:byte');
  const { output, receipt } = await buyOne(s, 10);
  assert.equal(output, 'abcabcabc');
  assert.deepEqual(verify(receipt, 'receipt', s.peer.id).usage, { per: 'unit:byte', quantity: 9 });
});

test('per-second offers bill elapsed seconds and stop when the cap runs out', async t => {
  const s = await seller(t, counter(400, 'x', 10), 1, 'second');
  const started = Date.now();
  const { receipt } = await buyOne(s, 2);
  const body = verify(receipt, 'receipt', s.peer.id);
  assert.deepEqual(body.usage, { per: 'second', quantity: 2 });
  assert.equal(body.simulatedCharged, 2);
  assert.ok(Date.now() - started < 3500, 'seller stopped at the paid time');
});

test('metered per job charges the price once; fixed-price offers are unchanged', async t => {
  const metered = await seller(t, counter(2), 5, 'job');
  const a = verify((await buyOne(metered, 5)).receipt, 'receipt', metered.peer.id);
  assert.deepEqual([a.simulatedCharged, a.usage], [5, { per: 'job', quantity: 1 }]);
  const fixed = await seller(t, counter(2), 5);
  const b = verify((await buyOne(fixed, 5)).receipt, 'receipt', fixed.peer.id);
  assert.equal(b.simulatedCharged, 5);
  assert.equal(Object.hasOwn(b, 'usage'), false);
});

test('metered offers are simulated-only for now', async () => {
  await assert.rejects(startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, per: 'unit:call', requireQuote: true, peers: [] }));
  await assert.rejects(startNode({ key: newKey(), listen: '127.0.0.1:0', per: 'unit:call', peers: [] }));
});

test('a session signs interim usage every step, and the receipt is at least the last step', async t => {
  const buyer = newKey();
  const node = await startNode({
    key: newKey(), listen: '127.0.0.1:0', price: 1, per: 'second', step: 1, adapter: counter(400, 'x', 10),
    peers: [{ id: publicID(buyer), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => node.stop());
  const [offer] = await getJSON(node.origin, LISTINGS);
  assert.equal(offer.body.details.step, 1);
  const seen = [];
  const peer = { id: node.id, origin: node.origin };
  const { receipt } = await requestJob(peer, offer, makeJob(offer, buyer, 3, { text: 'go' }), undefined, undefined, undefined,
    (envelope, usage) => seen.push([verify(envelope, 'usage', node.id).step, usage.quantity]));
  assert.ok(seen.length >= 2, 'interim usage frames arrived');
  seen.forEach(([step, quantity], i) => { assert.equal(step, i + 1); assert.ok(quantity >= 1 && quantity <= 3); });
  const body = verify(receipt, 'receipt', node.id);
  assert.deepEqual(body.usage, { per: 'second', quantity: 3 });
  assert.ok(body.usage.quantity >= seen.at(-1)[1]);
});

test('a session step needs a per-second offer, and buyers refuse bad interim frames', async () => {
  await assert.rejects(startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, per: 'unit:call', step: 1, peers: [] }));
  await assert.rejects(startNode({ key: newKey(), listen: '127.0.0.1:0', price: 1, per: 'second', step: 0, peers: [] }));
  const terms = { unit: 'simulated-credit', per: 'second', price: 2 };
  const frame = (step, quantity, charge = 2 * quantity) =>
    ({ requestHash: 'h', step, usage: { per: 'second', quantity }, simulatedCharged: charge });
  assert.equal(checkInterim(frame(1, 1), terms, 10).quantity, 1);
  assert.throws(() => checkInterim(frame(2, 1), terms, 10), /step/);
  assert.throws(() => checkInterim(frame(2, 1), terms, 10, { step: 1, quantity: 2 }), /backwards/);
  assert.throws(() => checkInterim(frame(1, 1, 3), terms, 10));
  assert.throws(() => checkInterim(frame(1, 6), terms, 10));
  assert.throws(() => checkInterim(frame(1, 1), { unit: 'simulated-credit/job', price: 2 }, 10));
});
