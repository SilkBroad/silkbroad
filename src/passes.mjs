// SPDX-License-Identifier: Apache-2.0
// Subscriptions (#105): a `per: period` offer sells access for details.period seconds. The paid job's stream
// carries a signed access pass, bound to the buyer key and the service, valid until expiresAt. Later jobs present
// the pass (PASS_HEADER) instead of a payment, sign a zero spend cap, and are billed nothing.
import { decode, encode, insist, integer, keys, sign, string, verify } from './protocol.mjs';

export const PASS_HEADER = 'x-silkbroad-pass';
export const MIN_PERIOD = 1;
export const MAX_PERIOD = 366 * 24 * 3600;
// Seconds of clock skew allowed between a seller's pass and the buyer checking it.
const SKEW = 5;

export function checkPeriod(period) { return integer(period, MIN_PERIOD, MAX_PERIOD, 'subscription period seconds'); }
export function isSubscription(offer) { return offer?.body?.terms?.per === 'period'; }

// Seller side: the pass for a delivered subscription job.
export function issuePass(key, { requestHash, buyer, service, period, now }) {
  return sign('pass', { requestHash, buyer, service, issuedAt: now, expiresAt: now + checkPeriod(period) }, key);
}

// Shape and signature of a pass from `seller` to `buyer` for `service`; returns its body. `now` checks it is current.
export function checkPass(env, { seller, buyer, service, now }) {
  const body = verify(env, 'pass', seller);
  keys(body, 'requestHash', 'buyer', 'service', 'issuedAt', 'expiresAt');
  string(body.requestHash, 64, 64, 'pass request');
  insist(body.buyer === buyer, 'pass is for another buyer');
  insist(body.service === service, 'pass is for another service');
  integer(body.issuedAt, 1, now + SKEW, 'pass issuedAt');
  integer(body.expiresAt, body.issuedAt + MIN_PERIOD, body.issuedAt + MAX_PERIOD, 'pass expiresAt');
  insist(now < body.expiresAt, 'expired pass');
  return body;
}

export function passHeader(env) { return encode(env).toString('base64url'); }
export function readPassHeader(value) {
  insist(typeof value === 'string' && /^[A-Za-z0-9_-]{1,4096}$/.test(value), 'invalid pass header');
  return decode(Buffer.from(value, 'base64url'));
}
