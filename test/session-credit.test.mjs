// SPDX-License-Identifier: Apache-2.0
// Sessions on prepaid credit (#104): a paid per-second session stops when the buyer's credit runs out,
// the receipt bills exactly the seconds used, and only that charge is spent from the balance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { startNode } from '../src/node.mjs';
import { exchange, getJSON, LISTINGS, JOBS, readJSON } from '../src/transport.mjs';
import { envelopeID, publicID, verify } from '../src/protocol.mjs';
import heartbeat from '../examples/connectors/heartbeat.mjs';

// An in-memory prepaid ledger in credits: authorize holds the buyer's whole balance as the job's limit,
// delivered spends only the metered charge, released spends nothing.
function prepaidLedger(balances) {
  const held = new Map(), log = [];
  return {
    metered: true, log, balances,
    details: { scheme: 'exact-eip3009', chainId: 84532, token: '0x4ed1ff679e295d36af42a40087878bce203062ac', payTo: '0x00000000000000000000000000000000000000aa', atomsPerCredit: 1000 },
    async authorize({ job, jobId, header }) {
      assert.equal(header, 'credit:' + jobId);
      assert.ok(!held.has(jobId), 'replayed job');
      held.set(jobId, job.publicKey);
      return { limit: balances.get(job.publicKey) ?? 0 };
    },
    async delivered({ jobId, charged }) {
      const buyer = held.get(jobId);
      assert.ok(Number.isSafeInteger(charged) && charged <= balances.get(buyer), 'charge above balance');
      balances.set(buyer, balances.get(buyer) - charged);
      log.push({ jobId, charged });
    },
    async released({ jobId }) { log.push({ jobId, released: true }); },
  };
}

test('a paid session ends when prepaid credit runs out; the receipt bills the steps used', async t => {
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const buyerKey = generateKeyPairSync('ed25519').privateKey;
  const buyer = publicID(buyerKey);
  const payment = prepaidLedger(new Map([[buyer, 5]]));
  const seller = await startNode({
    key: sellerKey, listen: '127.0.0.1:0', price: 2, per: 'second', step: 1, payment,
    connector: heartbeat({ everyMs: 100 }), peers: [{ id: buyer, origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = (await getJSON(seller.origin, LISTINGS)).filter(l => l.body.side === 'offer');
  assert.equal(offer.body.details.step, 1);
  const pay = async (o, j) => 'credit:' + envelopeID(j);

  // The buyer's cap allows 50 seconds, but 5 credits pay for 2 seconds at 2 each: the seller stops there.
  const steps = [];
  const job = makeJob(offer, buyerKey, 100, {});
  const { receipt } = await requestJob(peer, offer, job, undefined, undefined, pay, (envelope, usage) => steps.push(usage));
  const body = verify(receipt, 'receipt', seller.id);
  assert.deepEqual(body.usage, { per: 'second', quantity: 2 });
  assert.equal(body.simulatedCharged, 4);
  assert.equal(body.settlement, 'exact-eip3009');
  assert.ok(steps.length >= 1 && steps.every(s => s.quantity <= 2), 'interim steps stay within the credit');
  assert.deepEqual(payment.log, [{ jobId: envelopeID(job), charged: 4 }]);
  assert.equal(payment.balances.get(buyer), 1);

  // 1 credit left is less than one second: refused before any work, nothing spent.
  const broke = makeJob(offer, buyerKey, 100, {});
  const refused = await exchange(seller.origin, JOBS, { method: 'POST', payload: broke, headers: { 'x-silkbroad-payment': 'credit:' + envelopeID(broke) } });
  assert.equal(refused.statusCode, 402);
  assert.equal((await readJSON(refused)).error, 'insufficient_credit');
  assert.equal(payment.balances.get(buyer), 1);
  assert.deepEqual(payment.log.at(-1), { jobId: envelopeID(broke), released: true });
});

test('a paid metered offer needs a metering payment hook', async () => {
  const { metered, ...plain } = prepaidLedger(new Map());
  await assert.rejects(startNode({ key: generateKeyPairSync('ed25519').privateKey, listen: '127.0.0.1:0', price: 1,
    per: 'second', payment: plain, peers: [] }), /metering payment hook/);
});
