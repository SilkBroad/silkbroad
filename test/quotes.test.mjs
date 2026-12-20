import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createQuote, checkQuote, MAX_QUOTE_TTL } from '../src/quotes.mjs';
import {
  decode, encode, envelopeID, loadKey, MAX_CREDITS, publicID, sign, verify,
} from '../src/protocol.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';

const buyerKey = generateKeyPairSync('ed25519').privateKey;
const sellerKey = generateKeyPairSync('ed25519').privateKey;
const buyer = publicID(buyerKey), seller = publicID(sellerKey);
const now = 1000;
function listing(side, body = {}, key = side === 'bid' ? buyerKey : sellerKey) {
  return sign('listing', {
    origin: 'http://127.0.0.1:43191', service: 'inference/mock-v1', side,
    details: side === 'bid' ? { requirements: 'A synthetic echo service' } : { model: 'mock-echo' },
    terms: side === 'bid'
      ? { unit: 'simulated-credit/job', indicativeMax: 5 }
      : { unit: 'simulated-credit/job', price: 3 },
    issuedAt: now, expiresAt: now + 60, ...body,
  }, key);
}
function fixture() {
  const demand = listing('bid'), offer = listing('offer');
  const context = { demand, offer, buyer, seller, now };
  return { context, quote: createQuote({ ...context, key: sellerKey }) };
}
// Sign independently, including intentionally invalid seller claims, to test semantics.
function signedQuote(unsigned, key = sellerKey, domain = 'SilkBroad fixed quote v1\n') {
  return {
    ...unsigned,
    signature: edSign(null, Buffer.concat([Buffer.from(domain), encode(unsigned)]), key).toString('base64url'),
  };
}
function alter(quote, body, envelope = {}) {
  const { signature, ...unsigned } = quote;
  return signedQuote({ ...unsigned, ...envelope, body: { ...unsigned.body, ...body } });
}

test('two identities exchange a fixed quote bound to the exact signed bid and offer', () => {
  const { context, quote } = fixture();
  assert.notEqual(buyer, seller);
  assert.deepEqual(checkQuote(decode(encode(quote)), context), {
    buyer, demandId: envelopeID(context.demand), offerId: envelopeID(context.offer),
    service: 'inference/mock-v1', terms: { unit: 'simulated-credit/job', price: 3 },
    issuedAt: now, expiresAt: now + MAX_QUOTE_TTL,
  });
  // Returned data is detached from the envelope, including nested terms.
  const checked = checkQuote(quote, context);
  checked.terms.price = 999;
  assert.equal(quote.body.terms.price, 3);
  // A non-inference service needs no quote-protocol changes.
  const demand = listing('bid', { service: 'text/sha256-v1', details: { algorithm: 'sha256' } });
  const offer = listing('offer', { service: 'text/sha256-v1', details: { algorithm: 'sha256' } });
  const digestContext = { ...context, demand, offer };
  const digestQuote = createQuote({ ...digestContext, key: sellerKey });
  assert.equal(checkQuote(digestQuote, digestContext).service, 'text/sha256-v1');
});

test('quote verification requires both pins, original evidence, and the intended buyer', () => {
  const { context, quote } = fixture();
  for (const changed of [
    { buyer: undefined }, { seller: undefined }, { buyer: '' }, { seller: '' },
    { buyer: seller }, { seller: buyer }, { demand: undefined }, { offer: undefined },
  ]) assert.throws(() => checkQuote(quote, { ...context, ...changed }));
  assert.throws(() => checkQuote(alter(quote, { buyer: seller }), context), /another buyer/);
  assert.throws(() => createQuote({ ...context, key: buyerKey }), /offer seller/);
  assert.throws(() => createQuote({ ...context, buyer: seller, key: sellerKey }), /demand buyer/);
});

test('tampering, other signing domains, malformed signatures, versions and kinds fail closed', () => {
  const { context, quote } = fixture();
  assert.throws(() => checkQuote({ ...quote, body: { ...quote.body, buyer: seller } }, context), /signature/);
  assert.throws(() => checkQuote({ ...quote, body: { ...quote.body, terms: { ...quote.body.terms, price: 0 } } }, context), /signature/);
  const { signature, ...unsigned } = quote;
  for (const bad of [
    signedQuote(unsigned, buyerKey),
    signedQuote(unsigned, sellerKey, 'SilkBroad protocol envelope v1\n'),
    { ...quote, signature: signature + '=' },
    { ...quote, signature: signature.slice(0, -1) },
    { ...quote, signature: signature.slice(0, -1) + 'B' }, // noncanonical trailing bits
    { ...quote, version: 2 },
    { ...quote, kind: 'listing' },
    { ...quote, extra: true },
    alter(quote, { extra: true }),
  ]) assert.throws(() => checkQuote(bad, context));
  assert.throws(() => verify(quote, 'quote', seller), /version or kind/);
});

test('even a signed seller claim cannot change demand, offer, service, price or units', () => {
  const { context, quote } = fixture();
  for (const body of [
    { demandId: '0'.repeat(64) }, { offerId: '0'.repeat(64) },
    { demandId: 'not-a-digest' }, { offerId: 'A'.repeat(64) },
    { service: 'text/sha256-v1' },
    { terms: { unit: 'simulated-credit/job', price: 4 } },
    { terms: { unit: 'simulated-credit/token', price: 3 } },
    { terms: { unit: 'simulated-credit/job', price: '3' } },
    { terms: { unit: 'simulated-credit/job', price: 3, fee: 1 } },
  ]) assert.throws(() => checkQuote(alter(quote, body), context));
  // Re-signed substitutions still fail, including a refresh with identical terms.
  for (const demand of [
    listing('bid', { details: { requirements: 'different requirement' } }),
    listing('bid', { issuedAt: now - 1 }),
  ]) assert.throws(() => checkQuote(quote, { ...context, demand }), /different demand/);
  for (const offer of [
    listing('offer', { details: { model: 'different-model' } }),
    listing('offer', { origin: 'http://127.0.0.1:43192' }),
    listing('offer', { issuedAt: now - 1 }),
  ]) assert.throws(() => checkQuote(quote, { ...context, offer }), /different offer/);
});

test('evidence must itself be correctly signed, live, correctly sided and service compatible', () => {
  const { context, quote } = fixture();
  const badDemand = { ...context.demand, body: { ...context.demand.body, expiresAt: now + 100 } };
  const badOffer = { ...context.offer, body: { ...context.offer.body, terms: { unit: 'simulated-credit/job', price: 0 } } };
  for (const changed of [
    { demand: badDemand }, { offer: badOffer },
    { demand: listing('bid', {}, sellerKey) }, { offer: listing('offer', {}, buyerKey) },
    { demand: listing('offer', {}, buyerKey) }, { offer: listing('bid', {}, sellerKey) },
    { demand: listing('bid', { service: 'text/sha256-v1' }) },
    { demand: listing('bid', { expiresAt: now }) },
    { offer: listing('offer', { expiresAt: now }) },
    { offer: listing('offer', { terms: { unit: 'USD/job', price: 3 } }) },
    { demand: listing('bid', { extra: true }) },
  ]) {
    assert.throws(() => createQuote({ ...context, ...changed, key: sellerKey }));
    assert.throws(() => checkQuote(quote, { ...context, ...changed }));
  }
});

test('quote lifetime is bounded by both listings, a short TTL, and exact expiry', () => {
  const { context, quote } = fixture();
  assert.doesNotThrow(() => checkQuote(quote, { ...context, now: now + MAX_QUOTE_TTL - 1 }));
  assert.throws(() => checkQuote(quote, { ...context, now: now + MAX_QUOTE_TTL }), /expired/);
  for (const body of [
    { issuedAt: now + 1 }, { issuedAt: now - 1 },
    { expiresAt: now }, { expiresAt: now + MAX_QUOTE_TTL + 1 }, { expiresAt: now + 0.5 },
  ]) assert.throws(() => checkQuote(alter(quote, body), context));
  for (const field of ['demand', 'offer']) {
    const side = field === 'demand' ? 'bid' : 'offer';
    const bounded = { ...context, [field]: listing(side, { expiresAt: now + 2 }) };
    const short = createQuote({ ...bounded, key: sellerKey });
    assert.equal(short.body.expiresAt, now + 2);
    assert.throws(() => checkQuote(alter(short, { expiresAt: now + 3 }), bounded), /outlives/);
    assert.throws(() => createQuote({ ...bounded, key: sellerKey, expiresAt: now + 3 }), /outlives/);
  }
  for (const time of [NaN, -1, 0, 1000.5, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => checkQuote(quote, { ...context, now: time }), /current time/);
    assert.throws(() => createQuote({ ...context, key: sellerKey, now: time }), /current time/);
  }
});

test('payload bounds and canonical transport are enforced; price policy stays with callers', () => {
  const { context, quote } = fixture();
  assert.throws(() => checkQuote(alter(quote, { extra: 'x'.repeat(8192) }), context), /message too large/);
  const oversized = listing('bid', { details: { requirements: 'x'.repeat(8192) } });
  assert.throws(() => createQuote({ ...context, demand: oversized, key: sellerKey }), /message too large/);
  assert.throws(() => decode(Buffer.from(JSON.stringify(quote))), /non-canonical/);
  assert.throws(() => decode(Buffer.from('{"kind":"quote","kind":"quote"}')), /non-canonical/);
  // An indicative bid is unfunded demand, not a protocol-enforced cap.
  for (const price of [0, MAX_CREDITS]) {
    const offer = listing('offer', { terms: { unit: 'simulated-credit/job', price } });
    const signed = createQuote({ ...context, offer, key: sellerKey });
    assert.equal(checkQuote(signed, { ...context, offer }).terms.price, price);
  }
});

test('CLI peers discover demand, exchange a quote in the caller, and execute the exact quoted offer', async () => {
  await withNodes(async n => {
    const find = async (node, side) => JSON.parse(await cli('list', '--node', node)).find(e => e.body.side === side);
    const demand = await eventually(() => find(n.sellerOrigin, 'bid'), 'seller discovered buyer demand');
    const offer = await eventually(() => find(n.buyerOrigin, 'offer'), 'buyer discovered seller offer');
    const context = { demand, offer, buyer: n.buyerID, seller: n.sellerID };
    const quote = createQuote({ ...context, key: loadKey(n.sellerKey) });
    const checked = checkQuote(decode(encode(quote)), context);
    const localCap = 4; // Caller policy, not a signed demand balance.
    assert.ok(checked.terms.price <= localCap);
    const job = makeJob(offer, loadKey(n.buyerKey), localCap, { prompt: 'synthetic quote smoke' });
    assert.equal(job.body.offerId, checked.offerId);
    const result = await requestJob({ id: n.sellerID, origin: n.sellerOrigin }, offer, job);
    assert.match(result.output, /synthetic quote smoke/);
    assert.equal(verify(result.receipt, 'receipt', n.sellerID).simulatedCharged, checked.terms.price);
    assert.throws(() => checkQuote(quote, { ...context, buyer: n.sellerID }), /another buyer/);
    assert.throws(() => checkQuote(quote, { ...context, now: quote.body.expiresAt }), /expired/);
  });
});
