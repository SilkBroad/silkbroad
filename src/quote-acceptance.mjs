import { sign as edSign, verify as edVerify } from 'node:crypto';
import {
  checkJob, clock, decode, digest, encode, envelopeID, insist, keys, publicID, publicKey, VERSION,
} from './protocol.mjs';
import { checkQuote } from './quotes.mjs';

const DOMAIN = Buffer.from('SilkBroad quote acceptance v1\n');
function signingBytes(unsigned) { return Buffer.concat([DOMAIN, encode(unsigned)]); }
function snapshot(envelope) { return decode(encode(envelope)); }

function evidence({ demand, offer, quote, job, buyer, seller, now }) {
  const signedQuote = snapshot(quote), signedJob = snapshot(job);
  const quoted = checkQuote(signedQuote, { demand, offer, buyer, seller, now });
  const ordered = checkJob(signedJob, seller, now);
  insist(signedJob.publicKey === buyer, 'unexpected job buyer');
  insist(ordered.offerId === quoted.offerId && ordered.service === quoted.service,
    'quote and job select different offers or services');
  insist(quoted.terms.price <= ordered.maxCredits, 'quote exceeds signed job cap');
  return {
    quoteId: envelopeID(signedQuote), jobId: envelopeID(signedJob),
    expiresAt: Math.min(quoted.expiresAt, ordered.expiresAt),
  };
}

/**
 * Add the buyer's explicit signature over this exact quote/job pair.
 * Lifetime is derived from the existing signed evidence, with no independent lease.
 */
export function createQuoteAcceptance({
  key, demand, offer, quote, job, buyer, seller, now = clock(),
}) {
  insist(publicID(key) === buyer, 'acceptance key does not match pinned buyer');
  const { quoteId, jobId } = evidence({ demand, offer, quote, job, buyer, seller, now });
  const unsigned = {
    version: VERSION, kind: 'quote-acceptance', publicKey: buyer, body: { quoteId, jobId },
  };
  return {
    ...unsigned, signature: edSign(null, signingBytes(unsigned), key).toString('base64url'),
  };
}

/**
 * Verify a buyer-pinned acceptance and all evidence at the caller's current time.
 * Returns the two digests plus derived expiresAt; grants no automatic authority.
 */
export function checkQuoteAcceptance(envelope, {
  demand, offer, quote, job, buyer, seller, now = clock(),
}) {
  publicKey(buyer);
  publicKey(seller);
  const acceptance = snapshot(envelope);
  keys(acceptance, 'body', 'kind', 'version', 'publicKey', 'signature');
  const { version, kind, publicKey: author, body, signature } = acceptance;
  insist(version === VERSION && kind === 'quote-acceptance', 'wrong acceptance version or kind');
  insist(author === buyer, 'unexpected acceptance buyer');
  insist(typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature),
    'invalid acceptance signature encoding');
  const bytes = Buffer.from(signature, 'base64url');
  insist(bytes.length === 64 && bytes.toString('base64url') === signature,
    'invalid acceptance signature encoding');
  insist(edVerify(null, signingBytes({ version, kind, publicKey: author, body }),
    publicKey(buyer), bytes), 'invalid acceptance signature');
  keys(body, 'quoteId', 'jobId');
  digest(body.quoteId, 'quote ID');
  digest(body.jobId, 'job ID');
  const bound = evidence({ demand, offer, quote, job, buyer, seller, now });
  insist(body.quoteId === bound.quoteId, 'acceptance references a different quote');
  insist(body.jobId === bound.jobId, 'acceptance references a different job');
  return { ...body, expiresAt: bound.expiresAt };
}
