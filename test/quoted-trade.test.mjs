import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { DIGEST_SERVICE, digestService } from '../src/digest-service.mjs';
import { MAX_QUOTED_JOB, startNode } from '../src/node.mjs';
import {
  clock, decode, encode, envelopeID, MAX_MESSAGE, publicID, sha256, sign, verify,
} from '../src/protocol.mjs';
import { createQuote } from '../src/quotes.mjs';
import { createQuoteAcceptance } from '../src/quote-acceptance.mjs';
import { exchange, getJSON, JOBS, LISTINGS, MAX_STREAM, readJSON, readLines } from '../src/transport.mjs';

async function fixture(t, { requireQuote = true, hold = false } = {}) {
  const buyerKey = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const buyer = publicID(buyerKey), seller = publicID(sellerKey), other = publicID(otherKey);
  const nodes = [];
  t.after(async () => { await Promise.all(nodes.map(node => node.stop())); });
  const advertise = async key => {
    const node = await startNode({
      key, listen: '127.0.0.1:0', peers: [], demand: 'Synthetic digest service',
      bidMax: 5, bidTarget: { service: DIGEST_SERVICE },
    });
    nodes.push(node);
    return node;
  };
  const buyerNode = await advertise(buyerKey), otherNode = await advertise(otherKey);
  const counts = { validate: 0, stream: 0, aborted: false };
  const adapter = {
    ...digestService,
    validate(input) { counts.validate++; digestService.validate(input); },
    async *stream(input, signal) {
      counts.stream++;
      if (hold) {
        yield 'partial';
        await new Promise(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', resolve, { once: true });
        });
        counts.aborted = true;
        signal.throwIfAborted();
      } else yield* digestService.stream(input, signal);
    },
  };
  const config = {
    key: sellerKey, listen: '127.0.0.1:0', price: 3, requireQuote, adapter,
    peers: [{ id: buyer, origin: buyerNode.origin }, { id: other, origin: otherNode.origin }],
  };
  let sellerNode = await startNode(config);
  nodes.push(sellerNode);
  const [demand] = await getJSON(buyerNode.origin, LISTINGS);
  const [offer] = await getJSON(sellerNode.origin, LISTINGS);
  const quoted = (ad = offer, bid = demand, options = {}) => createQuote({
    demand: bid, offer: ad, key: sellerKey, buyer, ...options,
  });
  const accept = payload => ({
    ...payload, acceptance: createQuoteAcceptance({ ...payload, key: buyerKey, buyer, seller }),
  });
  const bundle = () => accept({
    demand, offer, quote: quoted(), job: makeJob(offer, buyerKey, 4, { text: 'abc' }),
  });
  const request = (payload, path = JOBS, method = 'POST') => exchange(sellerNode.origin, path, { method, payload });
  const refuse = async (payload, status, error, path = JOBS, method = 'POST') => {
    const response = await request(payload, path, method);
    assert.equal(response.statusCode, status);
    assert.deepEqual(await readJSON(response), { error });
    assert.deepEqual(counts, { validate: 0, stream: 0, aborted: false });
  };
  const restart = async () => {
    const listen = sellerNode.origin.slice('http://'.length);
    await sellerNode.stop();
    nodes.splice(nodes.indexOf(sellerNode), 1);
    sellerNode = await startNode({ ...config, listen });
    nodes.push(sellerNode);
    return (await getJSON(sellerNode.origin, LISTINGS))[0];
  };
  return { buyerKey, sellerKey, otherKey, buyer, seller, other, demand, offer, quoted, bundle,
    request, refuse, counts, restart, accept, get peer() { return { id: seller, origin: sellerNode.origin }; } };
}
async function completed(f, bundle) {
  const response = await f.request(bundle);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'application/x-ndjson');
  const frames = [];
  for await (const line of readLines(response, { lineLimit: MAX_MESSAGE, totalLimit: MAX_STREAM })) {
    frames.push(decode(line));
  }
  assert.equal(frames.length, 2);
  const chunk = verify(frames[0], 'chunk', f.seller);
  const receipt = verify(frames[1], 'receipt', f.seller);
  const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.deepEqual(chunk, { requestHash: envelopeID(bundle.job), seq: 0, text: expected });
  assert.deepEqual(receipt, {
    requestHash: envelopeID(bundle.job), seq: 1, outputHash: sha256(Buffer.from(expected)),
    simulatedCharged: 3, settlement: 'local-simulation-only',
  });
}
function changedQuote(quote, changes, key) {
  const { signature, ...unsigned } = quote;
  unsigned.body = { ...unsigned.body, ...changes };
  return {
    ...unsigned, signature: edSign(null, Buffer.concat([
      Buffer.from('SilkBroad fixed quote v1\n'), encode(unsigned),
    ]), key).toString('base64url'),
  };
}

// Independently sign even invalid claims to exercise the seller's checks.
function signedAcceptance(bundle, key, author = publicID(key)) {
  const unsigned = {
    version: 1, kind: 'quote-acceptance', publicKey: author,
    body: { quoteId: envelopeID(bundle.quote), jobId: envelopeID(bundle.job) },
  };
  return {
    ...unsigned, signature: edSign(null, Buffer.concat([
      Buffer.from('SilkBroad quote acceptance v1\n'), encode(unsigned),
    ]), key).toString('base64url'),
  };
}

test('opt-in seller verifies a signed wrapper and returns unchanged job-bound chunks and receipt', async t => {
  const f = await fixture(t);
  assert.notEqual(f.buyer, f.seller);
  assert.equal(f.offer.body.details.quoteRequired, true);
  assert.equal(f.offer.body.details.quoteAcceptanceRequired, true);
  const bundle = f.bundle();
  await completed(f, bundle);
  assert.equal(f.counts.validate, 1);
  assert.equal(f.counts.stream, 1);
  const replay = await f.request(bundle);
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(await readJSON(replay), { error: 'replay' });
  assert.equal(f.counts.stream, 1);
  const insufficient = { ...bundle, job: makeJob(f.offer, f.buyerKey, 2, { text: 'abc' }) };
  const validations = f.counts.validate;
  const underCap = await f.request({ ...insufficient, acceptance: signedAcceptance(insufficient, f.buyerKey) });
  assert.equal(underCap.statusCode, 400);
  assert.deepEqual(await readJSON(underCap), { error: 'invalid_acceptance' });
  assert.equal(f.counts.validate, validations);
  assert.equal(f.counts.stream, 1);
});

test('bare jobs, alternate routes, partial wrappers and malformed jobs cannot bypass quote-required mode', async t => {
  const f = await fixture(t), bundle = f.bundle();
  await f.refuse(bundle.job, 400, 'invalid_quoted_job');
  const { acceptance, ...legacyWrapper } = bundle;
  await f.refuse(legacyWrapper, 400, 'invalid_quoted_job');
  await f.refuse({ ...bundle, acceptance: null }, 400, 'invalid_acceptance');
  for (const payload of [
    { job: bundle.job }, { ...bundle, quote: null }, { ...bundle, extra: false },
    { ...bundle, requireQuote: false },
    { ...bundle, job: { ...bundle.job, body: { ...bundle.job.body, maxCredits: 5 } } },
  ]) await f.refuse(payload, 400, payload.quote === null ? 'invalid_quote' : 'invalid_quoted_job');
  for (const path of [JOBS + '/', JOBS + '?quote=false', '/v1/quoted-jobs', '/local/catalog']) {
    await f.refuse(bundle.job, 404, 'not_found', path);
  }
  await f.refuse(undefined, 404, 'not_found', JOBS, 'GET');
});

test('wrong buyer, seller, demand endpoint and exact offer bindings never invoke the adapter', async t => {
  const f = await fixture(t), bundle = f.bundle();
  await f.refuse({ ...bundle, job: makeJob(f.offer, f.otherKey, 4, { text: 'abc' }) }, 400, 'invalid_quote');
  const unknown = generateKeyPairSync('ed25519').privateKey;
  await f.refuse({ ...bundle, job: makeJob(f.offer, unknown, 4, { text: 'abc' }) }, 403, 'unknown_buyer');
  const otherOffer = sign('listing', {
    ...f.offer.body, details: { ...f.offer.body.details, unrelated: true },
  }, f.sellerKey);
  await f.refuse({ ...bundle, offer: otherOffer, quote: f.quoted(otherOffer) }, 400, 'invalid_quote');
  await f.refuse({
    ...bundle, offer: otherOffer, quote: f.quoted(otherOffer),
    job: makeJob(otherOffer, f.buyerKey, 4, { text: 'abc' }),
  }, 404, 'unknown_offer_or_service');
  const wrongDemand = sign('listing', {
    ...f.demand.body, details: { requirements: 'Different synthetic demand' },
  }, f.buyerKey);
  await f.refuse({ ...bundle, demand: wrongDemand }, 400, 'invalid_quote');
  const movedDemand = sign('listing', {
    ...f.demand.body, origin: 'http://127.0.0.1:1',
  }, f.buyerKey);
  await f.refuse({ ...bundle, demand: movedDemand, quote: f.quoted(f.offer, movedDemand) }, 400, 'invalid_quote');
  await f.refuse({ ...bundle, quote: changedQuote(bundle.quote, {}, f.otherKey) }, 400, 'invalid_quote');
  for (const change of [
    { buyer: f.other }, { service: 'inference/mock-v1' },
    { terms: { unit: 'simulated-credit/job', price: 4 } },
    { offerId: '0'.repeat(64) },
  ]) await f.refuse({ ...bundle, quote: changedQuote(bundle.quote, change, f.sellerKey) }, 400, 'invalid_quote');
});

test('an actually expired quote cannot validate or run the adapter or reserve its job ID', { timeout: 6000 }, async t => {
  const f = await fixture(t), bundle = f.bundle();
  bundle.quote = f.quoted(f.offer, f.demand, { expiresAt: clock() + 2 });
  bundle.acceptance = f.accept(bundle).acceptance;
  await sleep(Math.max(0, bundle.quote.body.expiresAt * 1000 - Date.now() + 25));
  await f.refuse(bundle, 400, 'invalid_quote');
  // A failed preflight did not consume this otherwise valid signed job's replay slot.
  await completed(f, f.accept({ ...bundle, quote: f.quoted() }));
  assert.equal(f.counts.stream, 1);
});

test('quote expiry cancels an admitted service even when the signed job has more time', { timeout: 6000 }, async t => {
  const f = await fixture(t, { hold: true }), bundle = f.bundle();
  bundle.quote = f.quoted(f.offer, f.demand, { expiresAt: clock() + 2 });
  bundle.acceptance = f.accept(bundle).acceptance;
  assert.ok(bundle.job.body.expiresAt > bundle.quote.body.expiresAt);
  const response = await f.request(bundle);
  assert.equal(response.statusCode, 200);
  const frames = [];
  await assert.rejects(async () => {
    for await (const line of readLines(response, { lineLimit: MAX_MESSAGE, totalLimit: MAX_STREAM })) {
      frames.push(decode(line));
    }
  });
  assert.equal(f.counts.stream, 1);
  assert.equal(f.counts.aborted, true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].kind, 'chunk');
  assert.equal(verify(frames[0], 'chunk', f.seller).text, 'partial');
});

test('wrapper and every inner job/envelope remain bounded before adapter validation', async t => {
  const f = await fixture(t), bundle = f.bundle();
  assert.equal(MAX_QUOTED_JOB, 5 * MAX_MESSAGE + 50);
  assert.equal(encode(bundle).length, Object.values(bundle).reduce((n, env) => n + encode(env).length, 0) + 50);
  await f.refuse({ ...bundle, extra: 'x'.repeat(MAX_QUOTED_JOB) }, 413, 'oversized_job');
  const boundary = { ...bundle, acceptance: '' };
  boundary.acceptance = 'x'.repeat(MAX_QUOTED_JOB - encode(boundary).length);
  assert.equal(encode(boundary).length, MAX_QUOTED_JOB);
  await f.refuse(boundary, 400, 'invalid_acceptance');
  boundary.acceptance += 'x';
  await f.refuse(boundary, 413, 'oversized_job');
  await f.refuse({ ...bundle, acceptance: { ...bundle.acceptance, extra: 'x'.repeat(MAX_MESSAGE) } },
    400, 'invalid_acceptance');
  const hugeJob = sign('job', { ...bundle.job.body, input: { text: 'x'.repeat(MAX_MESSAGE) } }, f.buyerKey);
  assert.ok(encode(hugeJob).length > MAX_MESSAGE);
  await f.refuse({ ...bundle, job: hugeJob }, 400, 'invalid_quoted_job');
  for (const field of ['demand', 'quote', 'offer']) {
    const oversized = { ...bundle[field], extra: 'x'.repeat(MAX_MESSAGE) };
    assert.ok(encode(oversized).length > MAX_MESSAGE);
    await f.refuse({ ...bundle, [field]: oversized }, 400, 'invalid_quote');
  }
});

test('restart nonce rejects the old quoted offer and job even with the same seller key and endpoint', async t => {
  const f = await fixture(t), previous = f.bundle();
  const fresh = await f.restart();
  assert.equal(fresh.publicKey, previous.offer.publicKey);
  assert.equal(fresh.body.origin, previous.offer.body.origin);
  assert.notEqual(fresh.body.details.offerNonce, previous.offer.body.details.offerNonce);
  await f.refuse(previous, 404, 'unknown_offer_or_service');
  await completed(f, f.accept({
    demand: f.demand, offer: fresh, quote: f.quoted(fresh),
    job: makeJob(fresh, f.buyerKey, 4, { text: 'abc' }),
  }));
});

test('default seller retains bare job behavior and invalid opt-in configuration fails before listening', async t => {
  const f = await fixture(t, { requireQuote: false });
  assert.equal(Object.hasOwn(f.offer.body.details, 'quoteRequired'), false);
  assert.equal(Object.hasOwn(f.offer.body.details, 'quoteAcceptanceRequired'), false);
  const response = await f.request(f.bundle());
  assert.equal(response.statusCode, 400);
  assert.deepEqual(await readJSON(response), { error: 'invalid_job' });
  assert.equal(f.counts.validate, 0);
  assert.equal((await requestJob(f.peer, f.offer, makeJob(f.offer, f.buyerKey, 4, { text: 'abc' }))).output,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  await assert.rejects(startNode({
    key: f.sellerKey, listen: '127.0.0.1:0', peers: [], price: 3, requireQuote: 'true',
  }), /requireQuote must be a boolean/);
  await assert.rejects(startNode({
    key: f.sellerKey, listen: '127.0.0.1:0', peers: [], requireQuote: true,
  }), /quote-required mode needs a seller offer/);
});

test('wrong-buyer or malformed acceptance cannot invoke the adapter or reserve the valid job', async t => {
  const f = await fixture(t), bundle = f.bundle();
  for (const acceptance of [
    signedAcceptance(bundle, f.otherKey),
    signedAcceptance(bundle, f.otherKey, f.buyer), // Copying the pinned ID cannot forge its signature.
    { ...bundle.acceptance, signature: bundle.acceptance.signature + '=' },
    { ...bundle.acceptance, kind: 'quote' },
    { ...bundle.acceptance, extra: true },
  ]) await f.refuse({ ...bundle, acceptance }, 400, 'invalid_acceptance');
  await completed(f, bundle);
  assert.equal(f.counts.validate, 1);
  assert.equal(f.counts.stream, 1);
});

test('valid acceptance for another compatible quote or job cannot be swapped into seller admission', async t => {
  const f = await fixture(t), bundle = f.bundle();
  const quote = f.quoted(f.offer, f.demand, { expiresAt: bundle.quote.body.expiresAt - 1 });
  const job = makeJob(f.offer, f.buyerKey, 4, { text: 'abc' });
  const otherQuote = f.accept({ ...bundle, quote });
  const otherJob = f.accept({ ...bundle, job });
  await f.refuse({ ...bundle, acceptance: otherQuote.acceptance }, 400, 'invalid_acceptance');
  await f.refuse({ ...bundle, quote }, 400, 'invalid_acceptance');
  await f.refuse({ ...bundle, acceptance: otherJob.acceptance }, 400, 'invalid_acceptance');
  await f.refuse({ ...bundle, job }, 400, 'invalid_acceptance');
  // Each record is individually valid; matching this new pair needs its own buyer signature.
  await completed(f, f.accept({ ...bundle, quote, job }));
  assert.equal(f.counts.stream, 1);
});

test('acceptance also expires with a shorter signed job and cannot extend that deadline', { timeout: 6000 }, async t => {
  const f = await fixture(t), bundle = f.bundle();
  bundle.job = sign('job', { ...bundle.job.body, expiresAt: clock() + 2 }, f.buyerKey);
  bundle.acceptance = f.accept(bundle).acceptance;
  assert.ok(bundle.job.body.expiresAt < bundle.quote.body.expiresAt);
  await sleep(Math.max(0, bundle.job.body.expiresAt * 1000 - Date.now() + 25));
  await f.refuse(bundle, 400, 'invalid_quoted_job');
});
