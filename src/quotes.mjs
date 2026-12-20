import { sign as edSign, verify as edVerify } from 'node:crypto';
import {
  checkListing, clock, decode, digest, encode, envelopeID, expiry, insist, integer,
  keys, MAX_JOB_TTL, MAX_LISTING_TTL, publicID, publicKey, VERSION,
} from './protocol.mjs';

// Separate domain and kind: the core protocol's closed kind set stays unchanged.
const DOMAIN = Buffer.from('SilkBroad fixed quote v1\n');
export const MAX_QUOTE_TTL = MAX_JOB_TTL;

function signingBytes(unsigned) { return Buffer.concat([DOMAIN, encode(unsigned)]); }
function readEnvelope(envelope) {
  // Snapshot plain JSON and enforce the existing 8 KiB canonical wire limit.
  return decode(encode(envelope));
}
function checkTime(now) {
  integer(now, 1, Number.MAX_SAFE_INTEGER - MAX_LISTING_TTL, 'current time');
}
function checkEvidence(demand, offer, buyer, seller, now) {
  publicKey(buyer);
  publicKey(seller);
  const signedDemand = readEnvelope(demand), signedOffer = readEnvelope(offer);
  const bid = checkListing(signedDemand, { now });
  const sale = checkListing(signedOffer, { now });
  insist(signedDemand.publicKey === buyer, 'unexpected demand buyer');
  insist(signedOffer.publicKey === seller, 'unexpected offer seller');
  insist(bid.side === 'bid' && sale.side === 'offer', 'expected buyer demand and seller offer');
  insist(bid.service === sale.service, 'demand and offer service mismatch');
  insist(bid.terms.unit === sale.terms.unit, 'demand and offer unit mismatch');
  return { signedDemand, signedOffer, bid, sale };
}

/**
 * Quote one job at the exact signed offer's price, addressed to the demand's buyer.
 * The caller decides whether the advertised requirements and price are acceptable.
 */
export function createQuote({ demand, offer, key, buyer, now = clock(), expiresAt }) {
  checkTime(now);
  const seller = publicID(key);
  const { signedDemand, signedOffer, bid, sale } = checkEvidence(demand, offer, buyer, seller, now);
  expiresAt ??= Math.min(now + MAX_QUOTE_TTL, bid.expiresAt, sale.expiresAt);
  const unsigned = {
    version: VERSION, kind: 'quote', publicKey: seller,
    body: {
      buyer, demandId: envelopeID(signedDemand), offerId: envelopeID(signedOffer),
      service: sale.service, terms: { unit: sale.terms.unit, price: sale.terms.price },
      issuedAt: now, expiresAt,
    },
  };
  const quote = {
    ...unsigned, signature: edSign(null, signingBytes(unsigned), key).toString('base64url'),
  };
  checkQuote(quote, { demand: signedDemand, offer: signedOffer, buyer, seller, now });
  return quote;
}

/**
 * Verify against explicit identity pins and the original signed demand and offer.
 * Returns a detached body; success is no authorization, reservation, or settlement.
 */
export function checkQuote(envelope, { demand, offer, buyer, seller, now = clock() }) {
  checkTime(now);
  publicKey(buyer);
  publicKey(seller);
  const quote = readEnvelope(envelope);
  keys(quote, 'body', 'kind', 'version', 'publicKey', 'signature');
  const { version, kind, publicKey: author, body, signature } = quote;
  insist(version === VERSION && kind === 'quote', 'wrong quote version or kind');
  insist(author === seller, 'unexpected quote seller');
  insist(typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature),
    'invalid quote signature encoding');
  const bytes = Buffer.from(signature, 'base64url');
  insist(bytes.length === 64 && bytes.toString('base64url') === signature,
    'invalid quote signature encoding');
  insist(edVerify(null, signingBytes({ version, kind, publicKey: author, body }),
    publicKey(author), bytes), 'invalid quote signature');

  keys(body, 'buyer', 'demandId', 'offerId', 'service', 'terms', 'issuedAt', 'expiresAt');
  insist(body.buyer === buyer, 'quote addressed to another buyer');
  digest(body.demandId, 'demand ID');
  digest(body.offerId, 'offer ID');
  const { signedDemand, signedOffer, bid, sale } = checkEvidence(demand, offer, buyer, seller, now);
  insist(body.demandId === envelopeID(signedDemand), 'quote is for a different demand');
  insist(body.offerId === envelopeID(signedOffer), 'quote is for a different offer');
  insist(body.service === sale.service, 'quote service mismatch');
  keys(body.terms, 'unit', 'price');
  insist(body.terms.unit === sale.terms.unit && body.terms.price === sale.terms.price,
    'quote terms mismatch');
  // No quote can predate or outlive either signed piece of evidence.
  integer(body.issuedAt, Math.max(bid.issuedAt, sale.issuedAt), now, 'quote issuedAt');
  expiry(body, now, MAX_QUOTE_TTL);
  insist(body.expiresAt <= Math.min(bid.expiresAt, sale.expiresAt), 'quote outlives demand or offer');
  return body;
}
