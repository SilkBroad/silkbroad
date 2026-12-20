import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { startNode } from '../src/node.mjs';
import { exchange, getJSON, LISTINGS, JOBS, readJSON } from '../src/transport.mjs';
import { envelopeID, publicID, verify } from '../src/protocol.mjs';

// The node only calls the hook; a real hook checks an EIP-3009 signature and journals it.
function fakePayment() {
  const log = [];
  return {
    log,
    details: { scheme: 'exact-eip3009', chainId: 84532, token: '0x4ed1ff679e295d36af42a40087878bce203062ac', payTo: '0x00000000000000000000000000000000000000aa', atomsPerCredit: 1000 },
    async authorize({ jobId, offer, header }) {
      assert.ok(header === 'ok:' + jobId, 'bad payment');
      assert.ok(!log.some(e => e.jobId === jobId), 'replayed payment');
      log.push({ step: 'authorized', jobId, price: offer.body.terms.price });
    },
    async delivered({ jobId, receiptId }) { log.push({ step: 'delivered', jobId, receiptId }); },
  };
}

test('paid offer: payment header is checked before work and delivery is journaled before the receipt', async t => {
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const buyerKey = generateKeyPairSync('ed25519').privateKey;
  const payment = fakePayment();
  const seller = await startNode({
    key: sellerKey, listen: '127.0.0.1:0', price: 3, payment,
    peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }],
  });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = (await getJSON(seller.origin, LISTINGS)).filter(l => l.body.side === 'offer');
  assert.deepEqual(offer.body.details.payment, payment.details);

  // An unpaid buyer is refused locally, and the seller refuses a job without the header.
  await assert.rejects(requestJob(peer, offer, makeJob(offer, buyerKey, 3, { prompt: 'x' })), /offer requires payment/);
  const bare = await exchange(seller.origin, JOBS, { method: 'POST', payload: makeJob(offer, buyerKey, 3, { prompt: 'x' }) });
  assert.equal(bare.statusCode, 402);
  assert.equal((await readJSON(bare)).error, 'payment_required');
  const forged = await exchange(seller.origin, JOBS, { method: 'POST', payload: makeJob(offer, buyerKey, 3, { prompt: 'x' }),
    headers: { 'x-silkbroad-payment': 'ok:' + '0'.repeat(64) } });
  assert.equal(forged.statusCode, 402);
  assert.equal((await readJSON(forged)).error, 'invalid_payment');
  assert.equal(payment.log.length, 0);

  const job = makeJob(offer, buyerKey, 3, { prompt: 'hello' });
  const { output, receipt } = await requestJob(peer, offer, job, undefined, undefined, async (o, j) => 'ok:' + envelopeID(j));
  assert.match(output, /hello/);
  assert.equal(verify(receipt, 'receipt', seller.id).settlement, 'exact-eip3009');
  assert.deepEqual(payment.log, [
    { step: 'authorized', jobId: envelopeID(job), price: 3 },
    { step: 'delivered', jobId: envelopeID(job), receiptId: envelopeID(receipt) },
  ]);

  // The same job again is a replay: nothing new is authorized or delivered.
  await assert.rejects(requestJob(peer, offer, job, undefined, undefined, async (o, j) => 'ok:' + envelopeID(j)), /HTTP 409/);
  assert.equal(payment.log.length, 2);
});

test('a payment method is refused for an offer that takes no payment', async t => {
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const buyerKey = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3,
    peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }] });
  t.after(() => seller.stop());
  const [offer] = await getJSON(seller.origin, LISTINGS);
  await assert.rejects(requestJob({ id: seller.id, origin: seller.origin }, offer, makeJob(offer, buyerKey, 3, { prompt: 'x' }),
    undefined, undefined, async () => 'x'), /takes no payment/);
});
