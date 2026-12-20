import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign, verify as edVerify } from 'node:crypto';
import {
  clock, decode, encode, envelopeID, MAX_MESSAGE, publicID, publicKey, sign, verify,
} from '../src/protocol.mjs';
import { createQuote } from '../src/quotes.mjs';
import { createQuoteAcceptance, checkQuoteAcceptance } from '../src/quote-acceptance.mjs';

const buyerKey = generateKeyPairSync('ed25519').privateKey;
const sellerKey = generateKeyPairSync('ed25519').privateKey;
const otherKey = generateKeyPairSync('ed25519').privateKey;
const buyer = publicID(buyerKey), seller = publicID(sellerKey), other = publicID(otherKey);
const origin = 'http://127.0.0.1:43191'; // Fixture claim only; no socket is opened.
function fixture({ now = 1000, service = 'text/sha256-v1', quoteExpiry = now + 30, jobExpiry = now + 30 } = {}) {
  const common = { origin, service, issuedAt: now, expiresAt: now + 120, details: {} };
  const demand = sign('listing', {
    ...common, side: 'bid', terms: { unit: 'simulated-credit/job', indicativeMax: 5 },
  }, buyerKey);
  const offer = sign('listing', {
    ...common, side: 'offer', terms: { unit: 'simulated-credit/job', price: 3 },
  }, sellerKey);
  const quote = createQuote({ demand, offer, key: sellerKey, buyer, now, expiresAt: quoteExpiry });
  const job = sign('job', {
    requestId: '11'.repeat(16), offerId: envelopeID(offer), seller, service, maxCredits: 4,
    input: { text: 'synthetic private input' }, issuedAt: now, expiresAt: jobExpiry,
  }, buyerKey);
  const context = { demand, offer, quote, job, buyer, seller, now };
  return { context, acceptance: createQuoteAcceptance({ ...context, key: buyerKey }) };
}
function resign(unsigned, key = buyerKey, domain = 'SilkBroad quote acceptance v1\n') {
  return {
    ...unsigned, signature: edSign(null, Buffer.concat([
      Buffer.from(domain), encode(unsigned),
    ]), key).toString('base64url'),
  };
}
function change(acceptance, body, fields = {}) {
  const { signature, ...unsigned } = acceptance;
  return resign({ ...unsigned, ...fields, body: { ...unsigned.body, ...body } });
}
function changedJob(job, body, key = buyerKey) { return sign('job', { ...job.body, ...body }, key); }

test('buyer acceptance signs only the exact quote/job digests with an independent domain', () => {
  const { context, acceptance } = fixture();
  assert.notEqual(buyer, seller);
  assert.deepEqual(acceptance.body, {
    quoteId: envelopeID(context.quote), jobId: envelopeID(context.job),
  });
  const { signature, ...unsigned } = acceptance;
  assert.ok(edVerify(null, Buffer.concat([
    Buffer.from('SilkBroad quote acceptance v1\n'), encode(unsigned),
  ]), publicKey(buyer), Buffer.from(signature, 'base64url')));
  assert.deepEqual(checkQuoteAcceptance(decode(encode(acceptance)), context), {
    ...acceptance.body, expiresAt: 1030,
  });
  assert.throws(() => verify(acceptance, 'quote-acceptance', buyer), /version or kind/);
  // Domain separation prevents using a signed ordinary record as an acceptance.
  for (const domain of ['SilkBroad protocol envelope v1\n', 'SilkBroad fixed quote v1\n']) {
    assert.throws(() => checkQuoteAcceptance(resign(unsigned, buyerKey, domain), context), /signature/);
  }
});

test('verification requires the pinned buyer and seller and the buyer must sign both records', () => {
  const { context, acceptance } = fixture();
  for (const changed of [
    { buyer: undefined }, { buyer: '' }, { seller: undefined }, { seller: '' },
    { buyer: other }, { seller: other },
  ]) assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, ...changed }));
  assert.throws(() => createQuoteAcceptance({ ...context, key: sellerKey }), /acceptance key/);
  const { signature, ...unsigned } = acceptance;
  assert.throws(() => checkQuoteAcceptance(resign(unsigned, otherKey), context), /signature/);
  const otherAcceptance = resign({ ...unsigned, publicKey: other }, otherKey);
  assert.throws(() => checkQuoteAcceptance(otherAcceptance, context), /acceptance buyer/);
  const job = changedJob(context.job, {}, otherKey);
  assert.throws(() => createQuoteAcceptance({ ...context, job, key: buyerKey }), /job buyer/);
  assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, job }), /job buyer/);
});

test('another valid quote for the same buyer and offer cannot be swapped into an acceptance', () => {
  const { context, acceptance } = fixture();
  const quote = createQuote({
    ...context, key: sellerKey, expiresAt: 1020,
  });
  assert.notEqual(envelopeID(quote), envelopeID(context.quote));
  assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, quote }), /different quote/);
  // This swap is valid context but requires a fresh buyer acceptance.
  const next = createQuoteAcceptance({ ...context, quote, key: buyerKey });
  assert.equal(checkQuoteAcceptance(next, { ...context, quote }).quoteId, envelopeID(quote));
  const demand = sign('listing', {
    ...context.demand.body, details: { requirements: 'Different synthetic demand' },
  }, buyerKey);
  const revisedQuote = createQuote({ ...context, demand, key: sellerKey });
  assert.throws(() => checkQuoteAcceptance(acceptance, {
    ...context, demand, quote: revisedQuote,
  }), /different quote/);
});

test('another valid signed job, input, cap, request ID or expiry cannot replace the accepted job', () => {
  const { context, acceptance } = fixture();
  for (const body of [
    { requestId: '22'.repeat(16) }, { input: { text: 'other synthetic input' } },
    { maxCredits: 5 }, { expiresAt: 1020 },
  ]) {
    const job = changedJob(context.job, body);
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, job }), /different job/);
    const next = createQuoteAcceptance({ ...context, job, key: buyerKey });
    assert.equal(checkQuoteAcceptance(next, { ...context, job }).jobId, envelopeID(job));
  }
});

test('acceptance lifetime is derived from the earlier quote/job expiry with exact boundary rejection', () => {
  for (const [quoteExpiry, jobExpiry] of [[1010, 1030], [1030, 1010]]) {
    const { context, acceptance } = fixture({ quoteExpiry, jobExpiry });
    assert.equal(checkQuoteAcceptance(acceptance, context).expiresAt, 1010);
    assert.doesNotThrow(() => checkQuoteAcceptance(acceptance, { ...context, now: 1009 }));
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, now: 1010 }), /expired/);
    assert.throws(() => createQuoteAcceptance({ ...context, key: buyerKey, now: 1010 }), /expired/);
  }
  const { context, acceptance } = fixture();
  // There is no independently extendable acceptance lease.
  assert.throws(() => checkQuoteAcceptance(change(acceptance, { expiresAt: 9999 }), context), /fields/);
  for (const now of [0, -1, NaN, 1000.5, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, now }), /current time/);
  }
});

test('all original signatures and quote/job compatibility remain required', () => {
  const { context, acceptance } = fixture();
  for (const field of ['demand', 'offer', 'quote', 'job']) {
    const tampered = structuredClone(context[field]);
    tampered.body.issuedAt--;
    assert.throws(() => createQuoteAcceptance({ ...context, [field]: tampered, key: buyerKey }));
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, [field]: tampered }));
  }
  for (const body of [
    { seller: other }, { service: 'inference/mock-v1' }, { offerId: '0'.repeat(64) }, { maxCredits: 2 },
  ]) {
    const job = changedJob(context.job, body);
    assert.throws(() => createQuoteAcceptance({ ...context, job, key: buyerKey }));
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, job }));
  }
  for (const field of ['demand', 'offer', 'quote', 'job']) {
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, [field]: undefined }));
  }
});

test('strict schemas, signatures, digests and payload bounds reject malformed acceptance records', () => {
  const { context, acceptance } = fixture();
  for (const invalid of [
    { ...acceptance, version: 2 }, { ...acceptance, kind: 'quote' },
    { ...acceptance, signature: acceptance.signature + '=' },
    { ...acceptance, signature: acceptance.signature.slice(0, -1) + 'B' },
    { ...acceptance, extra: true },
    { ...acceptance, body: { ...acceptance.body, quoteId: '0'.repeat(64) } },
    change(acceptance, { quoteId: '0'.repeat(64) }),
    change(acceptance, { jobId: '0'.repeat(64) }),
    change(acceptance, { quoteId: 'A'.repeat(64) }),
    change(acceptance, { jobId: 'not-a-hash' }),
    change(acceptance, { buyer }),
    resign({ version: 1, kind: 'quote-acceptance', publicKey: buyer, body: { quoteId: acceptance.body.quoteId } }),
  ]) assert.throws(() => checkQuoteAcceptance(invalid, context));
  assert.throws(() => checkQuoteAcceptance(change(acceptance, { extra: 'x'.repeat(MAX_MESSAGE) }), context),
    /message too large/);
  for (const field of ['demand', 'offer', 'quote', 'job']) {
    const oversized = { ...context[field], extra: 'x'.repeat(MAX_MESSAGE) };
    assert.throws(() => createQuoteAcceptance({ ...context, [field]: oversized, key: buyerKey }),
      /message too large/);
    assert.throws(() => checkQuoteAcceptance(acceptance, { ...context, [field]: oversized }),
      /message too large/);
  }
  assert.throws(() => decode(Buffer.from(JSON.stringify(acceptance))), /non-canonical/);
  assert.throws(() => decode(Buffer.from('{"jobId":1,"jobId":1}')), /non-canonical/);
});

test('generic services and the default clock work offline; verification returns detached data without state', () => {
  for (const service of ['text/sha256-v1', 'inference/mock-v1']) {
    const { context, acceptance } = fixture({ now: clock(), service });
    const { now, ...liveContext } = context;
    const live = createQuoteAcceptance({ ...liveContext, key: buyerKey });
    const checked = checkQuoteAcceptance(live, liveContext);
    checked.quoteId = '0'.repeat(64);
    assert.equal(live.body.quoteId, envelopeID(context.quote));
    assert.deepEqual(checkQuoteAcceptance(acceptance, liveContext), checkQuoteAcceptance(acceptance, liveContext));
    assert.equal(Object.hasOwn(acceptance.body, 'expiresAt'), false);
    assert.equal(Object.keys(acceptance.body).length, 2);
  }
});
