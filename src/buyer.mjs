import { randomBytes } from 'node:crypto';
import {
  checkListing, clock, decode, digest, encode, envelopeID, insist, inputHash, integer, jobSeconds, keys,
  MAX_CREDITS, MAX_INPUT, MAX_JOB_TTL, MAX_MESSAGE, publicID, sha256, sign, soldOut, string, verify,
} from './protocol.mjs';
import {
  inferenceTarget, MAX_CHUNK, MAX_OUTPUT, MAX_OUTPUT_FRAMES, LLAMA_SERVICE, OLLAMA_SERVICE,
} from './inference.mjs';
import { checkCharge, checkInterim, checkStep, receiptKeys } from './metering.mjs';
import { PROMPT_SERVICE, serviceTarget } from './services.mjs';
import { checkPass, isSubscription, PASS_HEADER, passHeader } from './passes.mjs';
import { MAX_PROMPT_CEILING, outputLimit, promptLimit, validatePromptUpTo } from './limits.mjs';
import { CATALOG, JOBS, LISTINGS, MAX_CATALOG, MAX_STREAM, PAID_SETTLEMENT, PAYMENT_HEADER, CREDIT_HEADER, exchange, getJSON, readJSON, readLines } from './transport.mjs';

export function filterOffers(catalog, peers, cap, target = inferenceTarget(), visible = () => true) {
  const peersByKey = new Map(peers.map(peer => [peer.id, peer]));
  insist(Array.isArray(catalog), 'catalog is not an array');
  const matching = new Map();
  const { service, ...requirements } = target;
  for (const ad of catalog) {
    // Trust only explicitly pinned key + loopback-origin pairs; never dial an arbitrary ad.
    const peer = peersByKey.get(ad?.publicKey);
    if (!peer) continue;
    try {
      const body = checkListing(ad, { peer });
      // A seller that says it is sold out (#286, details.capacity.available 0) would only answer 429 sold_out.
      if (body.side === 'offer' && body.service === service && body.terms.price <= cap && !soldOut(body) &&
        Object.entries(requirements).every(([name, value]) => Object.hasOwn(body.details, name) &&
          body.details[name] === value) &&
        // Side-delivery offers return a sealed grant (#103); only a buyer that asks for one takes them.
        (requirements.delivery !== undefined || body.details.delivery === undefined || body.details.delivery === 'on-protocol') &&
        visible(ad)) {
        matching.set(envelopeID(ad), ad);
      }
    } catch { /* the local view is a convenience, not an authority */ }
  }
  // A local report score (see moderation.mjs) ranks first; price and key break ties.
  const score = typeof visible.score === 'function' ? visible.score : () => 0;
  const scores = new Map([...matching].map(([id, ad]) => [id, score(ad)]));
  return [...matching].sort(([idA, a], [idB, b]) => scores.get(idB) - scores.get(idA) ||
    a.body.terms.price - b.body.terms.price || (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0))
    .map(([, ad]) => ad);
}

// Inputs above this size travel beside the signed job, bound by its inputHash, so the envelope stays small (#63).
export const INLINE_INPUT = 4096;
const detachedInputs = new WeakMap();

export function makeJob(offer, key, cap, input, { now = clock(), requestId = randomBytes(16).toString('hex') } = {}) {
  integer(cap, 0, MAX_CREDITS, 'spend cap');
  const size = encode(input).length;
  insist(size <= MAX_INPUT, 'job input exceeds ' + MAX_INPUT + ' bytes');
  const detached = size > INLINE_INPUT;
  const job = sign('job', {
    requestId, offerId: envelopeID(offer), seller: offer.publicKey, service: offer.body.service,
    maxCredits: cap, ...(detached ? { inputHash: inputHash(input) } : { input }), issuedAt: now, expiresAt: now + jobSeconds(offer.body),
  }, key);
  if (detached) detachedInputs.set(job, input);
  return job;
}

// The HTTP body for a job: the envelope itself, or { job, input } when the input is detached.
export function jobPayload(job) {
  if (job.body.input !== undefined) return job;
  const input = detachedInputs.get(job);
  insist(input !== undefined, 'detached job input is missing');
  return { job, input };
}

// pay(offer, job) returns the payment header value; it is required exactly when the offer asks for payment.
// pass (#105): a subscription pass from this seller replaces the payment; the job then signs a zero cap.
export async function requestJob(peer, offer, job, onChunk = () => {}, signal, pay, onUsage, pass) {
  checkListing(offer, { peer });
  insist(pass === undefined || (isSubscription(offer) && job.body.maxCredits === 0), 'a pass job is a zero-cap job on a subscription offer');
  const paid = offer.body.details.payment !== undefined && pass === undefined;
  insist(pass !== undefined || paid === (pay !== undefined), paid ? 'offer requires payment; configure a payment method' : 'offer takes no payment');
  const jobId = envelopeID(job);
  const headers = pass !== undefined ? { [PASS_HEADER]: passHeader(pass) } : paid ? { [PAYMENT_HEADER]: await pay(offer, job, jobId) } : {};
  // pay.outcome(jobId, ok, credit, charged), if present, learns whether the paid job was delivered, the prepaid
  // balance the seller reports for this buyer key, if any (batched credit, #66), and the receipt's charge.
  try {
    const response = await exchange(peer.origin, JOBS, {
      method: 'POST', payload: jobPayload(job), signal, certificate: peer.certificate, headers,
      // An offer that allows long jobs gets the whole job lifetime plus a little slack (#63).
      timeout: offer.body.details.maxSeconds !== undefined ? jobSeconds(offer.body) * 1000 + 5000
        : [OLLAMA_SERVICE, LLAMA_SERVICE, PROMPT_SERVICE].includes(offer.body.service) ? 25000 : 5000,
    });
    const reported = response.headers?.[CREDIT_HEADER];
    const result = await verifyJobResponse(response, peer, offer, job, onChunk, onUsage);
    if (paid) pay.outcome?.(jobId, true, typeof reported === 'string' && /^[0-9]{1,15}$/.test(reported) ? Number(reported) : undefined,
      result.receipt?.body?.simulatedCharged);
    return result;
  } catch (error) {
    if (paid) pay.outcome?.(jobId, false);
    throw error;
  }
}

// Shared stream verification only; callers retain all selection and dispatch policy.
// onUsage(envelope, usage) sees each signed interim usage frame of a metered session (#104).
export async function verifyJobResponse(response, peer, offer, job, onChunk = () => {}, onUsage = () => {}) {
  try {
    if (response.statusCode !== 200) {
      const body = await readJSON(response, MAX_MESSAGE);
      throw new Error('job rejected (HTTP ' + response.statusCode + '): ' + body.error);
    }
    insist(response.headers['content-type'] === 'application/x-ndjson', 'expected NDJSON stream');
    let output = '', receipt, index = 0, interim, pass;
    // A paid subscription job (#105) carries exactly one signed pass, after the output and before the receipt.
    const subscribing = isSubscription(offer) && job.body.maxCredits > 0;
    const requestHash = envelopeID(job);
    const cap = job.body.maxCredits;
    // The offer's own output limit (#63); a larger limit widens the stream budget by its worst-case JSON escaping.
    const maxOutput = outputLimit(offer.body.details);
    // Interim usage frames of a session (#104) get their own budget: one per step of the job's lifetime.
    const steps = offer.body.details.step === undefined ? 0 : Math.ceil(jobSeconds(offer.body) / checkStep(offer.body.details.step)) + 1;
    const totalLimit = MAX_STREAM + 6 * Math.max(0, maxOutput - MAX_OUTPUT) + steps * 1024;
    for await (const bytes of readLines(response, { lineLimit: MAX_MESSAGE, totalLimit })) {
      const envelope = decode(bytes);
      insist(!receipt, 'unexpected frame after receipt');
      const type = envelope?.kind;
      insist(type === 'chunk' || type === 'usage' || type === 'pass' || type === 'receipt', 'unexpected stream frame type');
      if (type === 'pass') {
        insist(subscribing && !pass && index > 0, 'unexpected pass');
        const body = checkPass(envelope, { seller: peer.id, buyer: job.publicKey, service: offer.body.service, now: clock() });
        insist(body.requestHash === requestHash, 'pass for another job');
        insist(body.expiresAt - body.issuedAt === offer.body.details.period, 'pass period does not match offer');
        pass = envelope;
        continue;
      }
      const frame = verify(envelope, type, peer.id);
      if (type === 'usage') {
        insist(frame.requestHash === requestHash, 'wrong usage request');
        insist(frame.step <= steps, 'unexpected usage frame');
        interim = { step: frame.step, quantity: checkInterim(frame, offer.body.terms, cap, interim).quantity };
        onUsage(envelope, frame.usage);
        continue;
      }
      insist(frame.requestHash === requestHash && frame.seq === index, 'wrong stream request or sequence');
      if (type === 'chunk') {
        insist(!pass, 'output after pass');
        keys(frame, 'requestHash', 'seq', 'text');
        string(frame.text, 1, MAX_CHUNK, 'chunk text');
        insist(index < MAX_OUTPUT_FRAMES, 'too many output chunks');
        output += frame.text;
        insist(Buffer.byteLength(output) <= maxOutput, 'oversized service output');
        onChunk(envelope);
        index++;
      } else {
        keys(frame, ...receiptKeys(frame));
        insist(index > 0, 'receipt without output');
        digest(frame.outputHash, 'output hash');
        insist(frame.outputHash === sha256(Buffer.from(output)), 'output does not match receipt');
        insist(frame.settlement === (offer.body.details.payment === undefined ? 'local-simulation-only' : PAID_SETTLEMENT),
          'unexpected settlement mode');
        // Fixed price, or price x the seller's signed usage, never above the job's cap (#100).
        const usage = checkCharge(frame, offer.body.terms, cap);
        insist(usage.quantity >= (interim?.quantity ?? 0), 'receipt bills less than interim usage');
        receipt = envelope;
      }
    }
    insist(receipt, 'stream ended without a receipt');
    insist(!subscribing || pass, 'subscription receipt without a pass');
    return { output, receipt, ...(pass ? { pass } : {}) };
  } finally {
    response.destroy();
  }
}

// This GET has no job, prompt or buyer signature. Only a refused connection or
// a valid current listing batch can establish a reason to skip a cached offer.
export async function preflightOffer(peer, offer) {
  checkListing(offer, { peer });
  let listings;
  try {
    listings = await getJSON(peer.origin, LISTINGS, 2 * MAX_MESSAGE + 10, 750, peer.certificate);
  } catch (error) {
    if (error.code === 'ECONNREFUSED' && error.syscall === 'connect') return 'unavailable';
    throw error;
  }
  insist(Array.isArray(listings) && listings.length <= 2, 'invalid preflight listing response');
  for (const listing of listings) checkListing(listing, { peer });
  const cachedID = envelopeID(offer);
  return listings.some(listing => envelopeID(listing) === cachedID) ? 'ready' : 'stale';
}

// Sessions (#104): `maxSteps` buys at most that many steps of a per-second offer with details.step. The job's
// signed cap becomes price x step x maxSteps (never above the buyer's cap), so the seller stops the session there
// and the receipt bills the seconds used.
export const MAX_SESSION_STEPS = 1e6;
// Free offers have no cap to stop at, so they are not sessions here.
export function isSession(offer) { return offer.body.terms.per === 'second' && offer.body.terms.price > 0 && offer.body.details.step !== undefined; }
export function sessionCap(offer, cap, maxSteps) {
  insist(isSession(offer), 'not a session offer');
  const steps = offer.body.terms.price * checkStep(offer.body.details.step) * maxSteps;
  return Math.min(cap, steps);
}

export class NoEligibleOffer extends Error {}

// Where a buyer reads offers: its own node's /local/catalog, or, with no node of its own, the signed /v1/listings
// of each pinned seller (a newcomer buying from the entry node needs only the one-file CLI). filterOffers still
// checks every signature and pin; a seller that does not answer is skipped unless none answers.
export async function offerCatalog({ node, nodeCertificate, peers }) {
  if (node !== undefined) return getJSON(node, CATALOG, undefined, undefined, nodeCertificate);
  insist(peers.length > 0, 'provide an expected seller with --peer');
  const reads = await Promise.allSettled(peers.map(peer => getJSON(peer.origin, LISTINGS, MAX_CATALOG, undefined, peer.certificate)));
  const answered = reads.filter(r => r.status === 'fulfilled' && Array.isArray(r.value));
  if (!answered.length) throw new Error('no --peer answered with its listings: ' + reads.map(r => r.reason?.message).filter(Boolean).join('; '));
  return answered.flatMap(r => r.value);
}

export async function buyService({
  node, peers, key, cap, input, target, label = target.service, onChunk, visible, nodeCertificate, preflight = false, pay,
  maxSteps, onUsage, subscribe = false, pass, limits, catalog,
}) {
  integer(cap, 0, MAX_CREDITS, 'spend cap');
  insist(typeof preflight === 'boolean', 'preflight must be boolean');
  if (maxSteps !== undefined) integer(maxSteps, 1, MAX_SESSION_STEPS, 'session steps');
  // Subscriptions (#105): subscribe buys a pass on a per-period offer; a pass job goes to that pass's seller only,
  // signs a zero cap and pays nothing. Without either, subscription offers are left out.
  insist(!(subscribe && pass !== undefined), 'subscribe or use a pass, not both');
  insist(maxSteps === undefined || (!subscribe && pass === undefined), 'a session is not a subscription');
  if (pass !== undefined) checkPass(pass, { buyer: publicID(key), service: target.service, now: clock() });
  const wantsPeriod = subscribe || pass !== undefined;
  // A prompt only goes to offers whose stated prompt limit fits it (#63).
  const fits = typeof input?.prompt === 'string'
    ? ad => { try { return Buffer.byteLength(input.prompt) <= promptLimit(ad.body.details); } catch { return false; } } : () => true;
  const offers = filterOffers(catalog ?? await offerCatalog({ node, nodeCertificate, peers }), peers, pass === undefined ? cap : MAX_CREDITS, target, visible)
    .filter(fits).filter(ad => maxSteps === undefined || isSession(ad)).filter(ad => isSubscription(ad) === wantsPeriod)
    .filter(ad => pass === undefined || ad.publicKey === pass.publicKey);
  let limited = false;
  for (const offer of offers) {
    const peer = peers.find(p => p.id === offer.publicKey);
    if (preflight) {
      if (await preflightOffer(peer, offer) !== 'ready') continue;
      // Time and local visibility can change while the read-only check runs.
      if (!filterOffers([offer], peers, pass === undefined ? cap : MAX_CREDITS, target, visible).length) continue;
    }
    let jobCap = pass !== undefined ? 0 : maxSteps === undefined ? cap : sessionCap(offer, cap, maxSteps);
    // Daily caps (#108): the job's cap shrinks to what is left today for this seller; offers above it are skipped.
    if (limits && pass === undefined) {
      jobCap = Math.min(jobCap, limits.room(offer.publicKey));
      if (offer.body.terms.price > jobCap) { limited = true; continue; }
    }
    // Dispatch is the boundary: no response or error from it enters selection again.
    const job = makeJob(offer, key, jobCap, input);
    if (pass !== undefined) {
      try { return { ...await requestJob(peer, offer, job, onChunk, undefined, undefined, onUsage, pass), job }; }
      catch (error) {
        // Fair use (#149): the seller counted details.passJobs jobs on this pass already.
        if (/\b429\b.*pass_exhausted/.test(error.message)) {
          throw new Error('pass_exhausted: this pass already covered its ' + offer.body.details.passJobs + ' jobs; buy a new one with --subscribe');
        }
        throw error;
      }
    }
    if (!limits) return { ...await requestJob(peer, offer, job, onChunk, undefined, pay, onUsage), job };
    const id = envelopeID(job);
    limits.reserve(id, offer.publicKey, jobCap);
    let result;
    try {
      result = await requestJob(peer, offer, job, onChunk, undefined, pay, onUsage);
    } catch (error) {
      // An unpaid job that failed cost nothing; a paid one keeps its full reservation, since the seller may still settle it.
      if (pay === undefined) limits.release(id);
      throw error;
    }
    limits.settle(id, result.receipt.body.simulatedCharged);
    return { ...result, job };
  }
  if (limited) throw new NoEligibleOffer('daily spend cap reached for every eligible ' + label + ' offer');
  throw new NoEligibleOffer('no live, trusted ' + label + (maxSteps === undefined ? '' : ' session') + (wantsPeriod ? ' subscription' : '') + ' offer within the spend cap');
}

export async function buy({ prompt, service, model, ...args }) {
  const input = { prompt };
  validatePromptUpTo(input, MAX_PROMPT_CEILING);
  const target = serviceTarget(service, model);
  const label = service === PROMPT_SERVICE ? 'prompt' : target.execution === 'ollama-loopback' ? 'Ollama' :
    target.execution === 'llama-cpp-loopback' ? 'llama.cpp' : 'mock';
  return buyService({ ...args, input, target, label });
}
