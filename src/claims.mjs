// SPDX-License-Identifier: Apache-2.0
// Problem reports and refunds (#289, spec claims.md). A buyer signs a `claim` about one job (embedding the job and
// the seller's receipt) and sends it to the seller; the seller answers with a signed `resolution`: refunded (with an
// on-chain tx hash), credited, or none. Refunds are voluntary: nothing here moves money.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkClaimsPolicy, checkJob, clock, REFUND_POLICIES, decode, encode, envelopeID, expiry, insist, integer, keys, MAX_JOB_SECONDS, publicID, sign, string, verify,
} from './protocol.mjs';
import { checkReceipt } from './verification.mjs';
import { CLAIMS, exchange, readBytes } from './transport.mjs';

export const PROBLEMS = Object.freeze(['not-delivered', 'wrong-output', 'incomplete', 'overcharged', 'other']);
export const OUTCOMES = Object.freeze(['refunded', 'credited', 'none']);
export const MAX_CLAIM_TTL = 7 * 24 * 60 * 60;
export const MAX_CLAIM = 32 * 1024;
export const MAX_NOTE = 512;
// A seller keeps at most this many claims on disk; past it new claims are refused (503) until some are resolved.
export const MAX_PENDING_CLAIMS = 10_000;
export { checkClaimsPolicy, REFUND_POLICIES };
const TX = /^0x[0-9a-f]{64}$/;

// The embedded job is long expired by the time anyone claims: check its signature and shape at its own issue time.
function checkPastJob(job, seller) {
  const issuedAt = job?.body?.issuedAt;
  integer(issuedAt, 1, Number.MAX_SAFE_INTEGER, 'claimed job issuedAt');
  return checkJob(job, seller ?? job.body.seller, issuedAt, MAX_JOB_SECONDS);
}

// Throws unless `claim` is a valid claim. `seller` pins the job's seller; `atomsPerCredit` (paid offers) bounds the
// refund by job.maxCredits; null means an unpaid offer (refund must be 0); undefined skips the bound.
export function checkClaim(claim, { seller, atomsPerCredit, now = clock() } = {}) {
  insist(encode(claim).length <= MAX_CLAIM, 'claim too large');
  const body = verify(claim, 'claim');
  keys(body, 'job', 'receipt', 'problem', 'note', 'refund', 'issuedAt', 'expiresAt');
  const job = checkPastJob(body.job, seller);
  insist(claim.publicKey === body.job.publicKey, 'a claim must be signed by the job\'s buyer');
  insist(PROBLEMS.includes(body.problem), 'invalid claim problem');
  if (body.receipt === null) insist(body.problem === 'not-delivered', 'only not-delivered claims may lack the receipt');
  else insist(checkReceipt(body.receipt, job.seller, { paid: true }).requestHash === envelopeID(body.job), 'receipt is not for the claimed job');
  string(body.note, 0, MAX_NOTE, 'claim note');
  const max = atomsPerCredit === undefined ? Number.MAX_SAFE_INTEGER : atomsPerCredit === null ? 0 : job.maxCredits * atomsPerCredit;
  integer(body.refund, 0, max, 'claim refund');
  expiry(body, now, MAX_CLAIM_TTL);
  return body;
}

export function createClaim(key, { job, receipt = null, problem, note = '', refund = 0 }, now = clock()) {
  const claim = sign('claim', { job, receipt, problem, note, refund, issuedAt: now, expiresAt: now + MAX_CLAIM_TTL }, key);
  checkClaim(claim, { now });
  return claim;
}

function checkResolutionBody(body, claim) {
  keys(body, 'claimId', 'requestHash', 'outcome', 'refund', 'tx', 'note');
  insist(body.claimId === envelopeID(claim), 'resolution is for another claim');
  insist(body.requestHash === envelopeID(claim.body.job), 'resolution is for another job');
  insist(OUTCOMES.includes(body.outcome), 'invalid resolution outcome');
  if (body.outcome === 'none') integer(body.refund, 0, 0, 'refund (none means 0)');
  else integer(body.refund, 1, Number.MAX_SAFE_INTEGER, 'refund');
  if (body.outcome === 'refunded') insist(typeof body.tx === 'string' && TX.test(body.tx), 'a refund names its transaction hash');
  else insist(body.tx === null, 'only refunded carries a tx');
  string(body.note, 0, MAX_NOTE, 'resolution note');
  return body;
}

// Throws unless `resolution` is the job's seller's answer to `claim`.
export function checkResolution(resolution, claim) {
  return checkResolutionBody(verify(resolution, 'resolution', claim.body.job.body.seller), claim);
}

export function createResolution(key, claim, { outcome, refund = 0, tx = null, note = '' }) {
  insist(publicID(key) === claim.body.job.body.seller, 'only the job\'s seller resolves its claims');
  const body = { claimId: envelopeID(claim), requestHash: envelopeID(claim.body.job), outcome, refund, tx, note };
  checkResolutionBody(body, claim);
  return sign('resolution', body, key);
}

// The seller's claim store: one directory, a `<job ID>.claim.json` per claimed job and, once decided, a
// `<job ID>.resolution.json` beside it. Files survive restarts, and `silkbroad claims` resolves them offline.
export function claimBook(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (jobId, kind) => join(dir, `${jobId}.${kind}.json`);
  const read = path => decode(readFileSync(path), MAX_CLAIM);
  return {
    dir,
    // The resolution of this job's claim, the stored claim, and whether one exists.
    get(jobId) {
      const claimPath = file(jobId, 'claim'), resolutionPath = file(jobId, 'resolution');
      if (!existsSync(claimPath)) return null;
      return { claim: read(claimPath), resolution: existsSync(resolutionPath) ? read(resolutionPath) : null };
    },
    count() { return readdirSync(dir).filter(f => f.endsWith('.claim.json')).length; },
    save(claim) { writeFileSync(file(envelopeID(claim.body.job), 'claim'), encode(claim), { flag: 'wx', mode: 0o600 }); },
    resolve(resolution) {
      const jobId = resolution.body.requestHash;
      const stored = this.get(jobId);
      insist(stored, 'no claim for that job');
      insist(!stored.resolution, 'that claim is already resolved');
      checkResolution(resolution, stored.claim);
      writeFileSync(file(jobId, 'resolution'), encode(resolution), { flag: 'wx', mode: 0o600 });
    },
    list() {
      return readdirSync(dir).filter(f => f.endsWith('.claim.json')).sort().map(f => {
        const jobId = f.slice(0, -'.claim.json'.length);
        const { claim, resolution } = this.get(jobId);
        return { jobId, claimId: envelopeID(claim), claim, resolution };
      });
    },
  };
}

export class ClaimRefusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Seller side of POST /v1/claims: check, store, answer. Returns { status: 200, resolution } or { status: 202 }.
// policy = details.claims or undefined; a `none` policy answers at once with a signed `none`.
export function takeClaim({ key, book, claim, policy, atomsPerCredit, now = clock() }) {
  const seller = publicID(key);
  let body;
  try { body = checkClaim(claim, { seller, atomsPerCredit, now }); } catch { throw new ClaimRefusal(400, 'invalid_claim'); }
  const jobId = envelopeID(body.job);
  const stored = book.get(jobId);
  if (stored) return stored.resolution ? { status: 200, resolution: stored.resolution } : { status: 202 };
  if (policy && body.job.body.issuedAt + policy.window < now) throw new ClaimRefusal(410, 'outside_claims_window');
  if (book.count() >= MAX_PENDING_CLAIMS) throw new ClaimRefusal(503, 'claims_full');
  book.save(claim);
  if (policy?.refund === 'none') {
    const resolution = createResolution(key, claim, { outcome: 'none', note: 'This offer does not refund; thank you for the report.' });
    book.resolve(resolution);
    return { status: 200, resolution };
  }
  return { status: 202 };
}

// Buyer side: send (or re-send) a claim to the seller's origin. Returns { status: 'resolved', resolution } with a
// checked resolution, or { status: 'pending', claimId }. Throws with the seller's error code on a refusal.
export async function sendClaim({ origin, certificate, claim, timeout = 10_000 }) {
  const response = await exchange(origin, CLAIMS, { method: 'POST', payload: claim, certificate, timeout });
  const bytes = await readBytes(response, MAX_CLAIM);
  if (response.statusCode === 202) return { status: 'pending', claimId: envelopeID(claim) };
  if (response.statusCode !== 200) {
    let code = 'http_' + response.statusCode;
    try { code = JSON.parse(bytes.toString()).error ?? code; } catch { /* keep the status */ }
    throw new Error('seller refused the claim: ' + code);
  }
  const resolution = decode(bytes, MAX_CLAIM);
  checkResolution(resolution, claim);
  return { status: 'resolved', resolution };
}
