import { checkClaim, checkResolution } from './claims.mjs';
import {
  checkListing, clock, digest, encode, envelopeID, publicID, expiry, insist, integer, keys, publicKey, sign, string, verify,
} from './protocol.mjs';
import { checkUsageShape, receiptKeys } from './metering.mjs';

export const MAX_REPORT_TTL = 7 * 24 * 60 * 60;
export const MAX_REPORTS = 64;
export const MAX_TRUSTED_REPORTERS = 16;
// Relay bounds: one neighbor response holds at most this many reports in at most this many bytes.
export const MAX_REPORTS_PER_RELAY = 16;
export const MAX_REPORT_BODY = 32 * 1024;
// /local/reports?reporter=KEY takes at most this many keys per request (keeps the URL well under 8 KB).
export const MAX_REPORTER_FILTER = 32;
export const REASONS = Object.freeze(['abuse', 'fraud', 'prohibited-service', 'spam', 'low-quality', 'overcharged', 'unresolved-claim']);
const reasons = new Set(REASONS);

// An `overcharged` report (#108) carries the disputed receipt as evidence: it must be signed by the
// reported seller, so anyone can see what was billed. It is a mild reason (-1); a paid review settles more.
function checkDisputedReceipt(body) {
  insist(body.subjectType === 'peer', 'an overcharged report names the seller as a peer');
  const receipt = verify(body.receipt, 'receipt', body.subject);
  keys(receipt, ...receiptKeys(receipt));
  digest(receipt.requestHash, 'receipt request hash');
  digest(receipt.outputHash, 'receipt output hash');
  integer(receipt.seq, 1, Number.MAX_SAFE_INTEGER, 'receipt seq');
  integer(receipt.simulatedCharged, 0, Number.MAX_SAFE_INTEGER, 'receipt charge');
  string(receipt.settlement, 1, 64, 'receipt settlement');
  if (receipt.usage !== undefined) checkUsageShape(receipt.usage);
}

// An `unresolved-claim` report (#289, spec claims.md#escalation) carries the reporter's own claim and optionally the
// job's offer and the seller's answer, so anyone can see what was asked, promised and answered.
function checkUnresolvedClaim(body, signer, now) {
  insist(body.subjectType === 'peer', 'an unresolved-claim report names the seller as a peer');
  insist(body.claim?.publicKey === signer, 'an unresolved-claim report carries the reporter\'s own claim');
  // The claim may have expired by now (that is often the point): check it at its own issue time.
  const claim = checkClaim(body.claim, { seller: body.subject, now: body.claim.body?.issuedAt });
  if (body.offer !== undefined) {
    checkListing(body.offer, { now: body.offer?.body?.issuedAt });
    insist(body.offer.publicKey === body.subject && envelopeID(body.offer) === claim.job.body.offerId, 'evidence offer is not the claimed job\'s');
  }
  if (body.resolution !== undefined) {
    checkResolution(body.resolution, body.claim);
    insist(body.resolution.body.outcome === 'none', 'a refunded or credited claim is resolved');
  }
}

function checkBody(body, now, signer) {
  const overcharged = body?.reason === 'overcharged', unresolved = body?.reason === 'unresolved-claim';
  if (overcharged) keys(body, 'subjectType', 'subject', 'reason', 'receipt', 'issuedAt', 'expiresAt');
  else if (unresolved) keys(body, 'subjectType', 'subject', 'reason', 'claim', ...['offer', 'resolution'].filter(k => Object.hasOwn(body, k)), 'issuedAt', 'expiresAt');
  else keys(body, 'subjectType', 'subject', 'reason', 'issuedAt', 'expiresAt');
  if (body.subjectType === 'listing') digest(body.subject, 'reported listing ID');
  else {
    insist(body.subjectType === 'peer', 'invalid report subject type');
    publicKey(body.subject);
  }
  insist(reasons.has(body.reason), 'invalid report reason');
  if (overcharged) checkDisputedReceipt(body);
  if (unresolved) checkUnresolvedClaim(body, signer, now);
  expiry(body, now, MAX_REPORT_TTL);
  return body;
}

// Throws unless the report is signed, well formed and unexpired (used by gossip, which must reject, not drop).
export function checkReport(report, now = clock()) {
  insist(encode(report).length <= MAX_REPORT_BODY, 'report too large');
  return checkBody(verify(report, 'report'), now, report.publicKey);
}

export function createReport(key, { subjectType, subject, reason, receipt, claim, offer, resolution }, now = clock()) {
  const body = { subjectType, subject, reason, ...(receipt === undefined ? {} : { receipt }), ...(claim === undefined ? {} : { claim }),
    ...(offer === undefined ? {} : { offer }), ...(resolution === undefined ? {} : { resolution }), issuedAt: now, expiresAt: now + MAX_REPORT_TTL };
  checkBody(body, now, publicID(key));
  return sign('report', body, key);
}

// A trust list is a curator's signed list of reporter keys. It counts only for clients that name the
// curator with --trust-curator; lists never chain, and there are no default trusted keys.
export const MAX_TRUST_LIST_TTL = 30 * 24 * 60 * 60;
export const MAX_TRUST_LISTS = 8;
export const SEVERE_REASONS = Object.freeze(['abuse', 'fraud', 'prohibited-service']);
// Opt-in hiding: a listing at or below this score is hidden (one severe trusted report, or two mild ones).
export const HIDE_SCORE = -2;
const severe = new Set(SEVERE_REASONS);

function checkTrustList(body, now) {
  keys(body, 'trusted', 'issuedAt', 'expiresAt');
  insist(Array.isArray(body.trusted) && body.trusted.length >= 1 &&
    body.trusted.length <= MAX_TRUSTED_REPORTERS, 'invalid trust list');
  for (const id of body.trusted) publicKey(id);
  insist(new Set(body.trusted).size === body.trusted.length, 'duplicate key in trust list');
  expiry(body, now, MAX_TRUST_LIST_TTL);
  return body;
}

// Throws unless the trust list is signed, well formed and unexpired (used by gossip and node relays).
export function checkSignedTrustList(list, now = clock()) { return checkTrustList(verify(list, 'trust-list'), now); }

export function createTrustList(key, trusted, now = clock(), ttl = MAX_TRUST_LIST_TTL) {
  const body = { trusted, issuedAt: now, expiresAt: now + ttl };
  checkTrustList(body, now);
  return sign('trust-list', body, key);
}

// An attestation (src/verification.mjs) from a trusted reviewer moves its seller: +1 if it passed, -1 if it failed.
// Each reviewer counts once per seller, by its worst verdict. Reviewers are trusted like reporters.
export const MAX_ATTESTATIONS = 64;
const ATTESTATION_KEYS = ['receiptId', 'seller', 'requestHash', 'outputHash', 'method', 'passes', 'score', 'evidence'];

function readAttestation(attestation) {
  const body = structuredClone(verify(attestation, 'attestation'));
  keys(body, ...ATTESTATION_KEYS);
  publicKey(body.seller);
  insist(typeof body.passes === 'boolean', 'invalid attestation verdict');
  insist(attestation.publicKey !== body.seller, 'seller cannot attest its own result');
  return { signer: attestation.publicKey, seller: body.seller, passes: body.passes };
}

function trustedKeys(trusted, lists, now) {
  const keys = new Set(trusted);
  for (const list of lists) {
    try { for (const id of checkTrustList(list, now).trusted) keys.add(id); } catch { /* expired or malformed list */ }
  }
  return keys;
}

// The reporter keys a client trusts now: its own --trust-reporter keys plus those on live, validly signed
// lists by curators it names. Used to ask a node only for these reporters' reports.
export function trustedReporters({ trusted = [], curators = [], trustLists = [] } = {}, now = clock()) {
  const allowed = new Set(curators), lists = [];
  for (const list of trustLists) {
    if (!allowed.has(list?.publicKey)) continue;
    try { lists.push(verify(list, 'trust-list')); } catch { /* invalid lists add nobody */ }
  }
  return trustedKeys(trusted, lists, now);
}

export function createLocalPolicy({
  reports = [], trusted = [], curators = [], trustLists = [], attestations = [], hide = false,
} = {}) {
  insist(Array.isArray(reports) && reports.length <= MAX_REPORTS, 'too many report files');
  insist(Array.isArray(attestations) && attestations.length <= MAX_ATTESTATIONS, 'too many attestation files');
  insist(Array.isArray(trusted) && trusted.length <= MAX_TRUSTED_REPORTERS, 'too many trusted reporters');
  insist(Array.isArray(curators) && curators.length <= MAX_TRUSTED_REPORTERS, 'too many trusted curators');
  insist(Array.isArray(trustLists) && trustLists.length <= MAX_TRUST_LISTS, 'too many trust lists');
  insist(typeof hide === 'boolean', 'hide must be boolean');
  for (const id of [...trusted, ...curators]) publicKey(id);
  const allowedCurators = new Set(curators);
  const lists = [];
  for (const list of trustLists) {
    if (!allowedCurators.has(list?.publicKey)) continue;
    try { lists.push(structuredClone(verify(list, 'trust-list'))); } catch { /* invalid lists cannot affect policy */ }
  }
  const signed = [];
  for (const report of reports) {
    try { signed.push({ signer: report.publicKey, body: structuredClone(verify(report, 'report')) }); } catch { /* invalid signature cannot affect policy */ }
  }
  const verdicts = [];
  for (const attestation of attestations) {
    try { verdicts.push(readAttestation(attestation)); } catch { /* invalid attestations cannot affect policy */ }
  }
  const trustedAt = now => trustedKeys(trusted, lists, now);
  // Each trusted reporter lowers a listing once, by its worst current report: -2 severe, -1 otherwise.
  const score = (listing, now = clock()) => {
    const allowed = trustedAt(now);
    const worst = new Map();
    let listingId;
    for (const { signer, body } of signed) {
      if (!allowed.has(signer)) continue;
      try { checkBody(body, now); } catch { continue; }
      const hit = (body.subjectType === 'peer' && body.subject === listing.publicKey) ||
        (body.subjectType === 'listing' && body.subject === (listingId ??= envelopeID(listing)));
      if (hit) worst.set(signer, Math.min(worst.get(signer) ?? 0, severe.has(body.reason) ? -2 : -1));
    }
    const reviews = new Map();
    for (const { signer, seller, passes } of verdicts) {
      if (seller !== listing.publicKey || !allowed.has(signer)) continue;
      reviews.set(signer, Math.min(reviews.get(signer) ?? 1, passes ? 1 : -1));
    }
    let total = 0;
    for (const value of [...worst.values(), ...reviews.values()]) total += value;
    return total;
  };
  const visible = (listing, now = clock()) => !hide || score(listing, now) > HIDE_SCORE;
  visible.score = score;
  return visible;
}

// Stable: equal scores keep their incoming order.
export function rankListings(listings, visible, now = clock()) {
  const score = visible?.score ?? (() => 0);
  return listings.filter(listing => !visible || visible(listing, now))
    .map((listing, index) => ({ listing, index, score: score(listing, now) }))
    .sort((a, b) => b.score - a.score || a.index - b.index).map(entry => entry.listing);
}

// Relaying never means trusting: a node keeps any well-formed, signed, unexpired report and each
// client's policy still decides whose reports count. Invalid rows are dropped; duplicates collapse by hash.
export function readReports(records, { now = clock(), limit = MAX_REPORTS_PER_RELAY } = {}) {
  insist(Array.isArray(records) && records.length <= limit, 'too many reports');
  const found = new Map();
  for (const report of records) {
    try {
      checkReport(report, now);
      found.set(envelopeID(report), report);
    } catch { /* unsigned, tampered, malformed or expired reports are not relayed */ }
  }
  return found;
}

export function currentReports(batches, now = clock()) {
  const found = new Map();
  for (const batch of batches) {
    for (const [id, report] of batch) {
      if (report.body.expiresAt > now) found.set(id, report);
      if (found.size >= MAX_REPORTS) return [...found.values()];
    }
  }
  return [...found.values()];
}
