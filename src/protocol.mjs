import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync,
  sign as edSign, verify as edVerify,
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { checkTerms } from './metering.mjs';

export const VERSION = 1;
// Listings live 30 min and are re-signed every 15 min or on change, so gossip stays cheap at 10k nodes (#62).
export const MAX_LISTING_TTL = 1800;
export const MAX_JOB_TTL = 30;
// Most jobs one subscription pass may cover (details.passJobs, #149).
export const MAX_PASS_JOBS = 1_000_000;
// An offer may allow longer jobs (details.maxSeconds), up to this protocol ceiling of 10 minutes (#63).
export const MAX_JOB_SECONDS = 600;
export const MAX_CREDITS = 1_000_000;
export const MAX_MESSAGE = 8192;
// A job may carry its input beside the signed envelope, bound by inputHash, up to this many bytes (#63).
export const MAX_INPUT = 1_048_576;
const PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DOMAIN = 'SilkBroad protocol envelope v1\n';
const kinds = new Set(['listing', 'job', 'chunk', 'usage', 'pass', 'receipt', 'report', 'attestation', 'trust-list', 'claim', 'resolution']);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function insist(condition, message) {
  if (!condition) throw new Error(message);
}
export function canonical(x) {
  if (typeof x === 'string') {
    insist(x.isWellFormed(), 'invalid Unicode string');
    return JSON.stringify(x);
  }
  if (x === null || typeof x === 'boolean') return JSON.stringify(x);
  if (typeof x === 'number') {
    insist(Number.isSafeInteger(x), 'only safe integers permitted');
    return JSON.stringify(x);
  }
  if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']';
  insist(x && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null),
    'expected plain JSON data');
  return '{' + Object.keys(x).sort().map(k => canonical(k) + ':' + canonical(x[k])).join(',') + '}';
}

export function encode(value) { return Buffer.from(canonical(value)); }
export function decode(bytes, limit = MAX_MESSAGE) {
  insist(bytes.length <= limit, 'message too large');
  const raw = utf8.decode(bytes);
  const value = JSON.parse(raw);
  insist(canonical(value) === raw, 'non-canonical JSON');
  return value;
}
export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function envelopeID(envelope) { return sha256(encode(envelope)); }
export function inputHash(input) { return sha256(encode(input)); }
export function clock() { return Math.floor(Date.now() / 1000); }
export function keys(value, ...names) {
  insist(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(n => Object.hasOwn(value, n)),
  'unexpected or missing fields');
}
export function integer(x, min, max, label) {
  insist(Number.isSafeInteger(x) && x >= min && x <= max, 'invalid ' + label);
  return x;
}
export function string(x, min, max, label) {
  insist(typeof x === 'string' && x.isWellFormed() &&
    Buffer.byteLength(x) >= min && Buffer.byteLength(x) <= max, 'invalid ' + label);
  return x;
}
export function digest(x, label) {
  insist(typeof x === 'string' && /^[0-9a-f]{64}$/.test(x), 'invalid ' + label);
}
function rawBase64URL(x, length) {
  insist(typeof x === 'string' && /^[A-Za-z0-9_-]+$/.test(x), 'invalid base64url');
  const b = Buffer.from(x, 'base64url');
  insist(b.length === length && b.toString('base64url') === x, 'invalid base64url length/encoding');
  return b;
}
export function publicKey(x) {
  return createPublicKey({
    type: 'spki', format: 'der', key: Buffer.concat([PREFIX, rawBase64URL(x, 32)]),
  });
}
export function publicID(privateKey) {
  insist(privateKey.asymmetricKeyType === 'ed25519', 'expected an Ed25519 key');
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return der.subarray(PREFIX.length).toString('base64url');
}
export function createKey(path) {
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  return publicID(privateKey);
}
export function loadKey(path) { return createPrivateKey(readFileSync(path)); }
function signingBytes(unsigned) { return Buffer.concat([Buffer.from(DOMAIN), encode(unsigned)]); }
export function sign(kind, body, key) {
  insist(kinds.has(kind), 'unknown envelope kind');
  const unsigned = { version: VERSION, kind, publicKey: publicID(key), body };
  return { ...unsigned, signature: edSign(null, signingBytes(unsigned), key).toString('base64url') };
}
export function verify(envelope, kind, signer) {
  keys(envelope, 'body', 'kind', 'version', 'publicKey', 'signature');
  const { version, publicKey: author, signature, body } = envelope;
  insist(version === VERSION && kinds.has(kind) && envelope.kind === kind, 'wrong envelope version or kind');
  insist(!signer || signer === author, 'unexpected signer');
  insist(edVerify(null, signingBytes({ version, kind, publicKey: author, body }),
    publicKey(author), rawBase64URL(signature, 64)), 'invalid signature');
  return body;
}

export function expiry(body, now, ttl) {
  integer(body.issuedAt, 1, now + 5, 'issuedAt');
  integer(body.expiresAt, body.issuedAt + 1, body.issuedAt + ttl, 'expiresAt');
  insist(body.expiresAt > now, 'expired message');
}
export function serviceID(x) {
  insist(typeof x === 'string' && x.length <= 64 &&
    /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(x), 'invalid versioned service');
  return x;
}
export function loopback(x, allowZero = false) {
  insist(typeof x === 'string' && /^https?:\/\/127\.0\.0\.1:(?:0|[1-9]\d{0,4})$/.test(x),
    'expected explicit HTTP(S) on 127.0.0.1:PORT');
  integer(Number(x.slice(x.lastIndexOf(':') + 1)), allowZero ? 0 : 1, 65535, 'port');
  return x;
}
// A peer origin is HTTP(S) on loopback, or HTTPS on a public/LAN IPv4 address or DNS name.
// Plain HTTP never leaves loopback; non-loopback peers always need a pinned certificate.
export function peerOrigin(x) {
  if (typeof x === 'string' && x.startsWith('http://')) return loopback(x);
  const m = typeof x === 'string' && x.length <= 270 &&
    /^https:\/\/((?:\d{1,3}\.){3}\d{1,3}|(?=[a-z0-9.-]{1,253}:)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?):(0|[1-9]\d{0,4})$/.exec(x);
  insist(m, 'expected https://HOST:PORT or HTTP(S) on 127.0.0.1:PORT');
  if (/^[\d.]+$/.test(m[1])) insist(m[1].split('.').every(o => o === String(Number(o)) && Number(o) <= 255), 'invalid IPv4 host');
  integer(Number(m[2]), 1, 65535, 'port');
  return x;
}
export function parsePeer(spec) {
  const [id, origin, extra] = spec.split('@');
  insist(extra === undefined, 'expected KEY@ORIGIN');
  publicKey(id);
  return { id, origin: peerOrigin(origin) };
}

export function checkListing(env, { now = clock(), peer } = {}) {
  const body = verify(env, 'listing', peer?.id);
  keys(body, 'side', 'service', 'origin', 'terms', 'details', 'issuedAt', 'expiresAt');
  insist(body.side === 'offer' || body.side === 'bid', 'invalid listing side');
  serviceID(body.service);
  peerOrigin(body.origin);
  insist(!peer || body.origin === peer.origin, 'listing endpoint does not match configured peer');
  expiry(body, now, MAX_LISTING_TTL);
  insist(body.details && typeof body.details === 'object' && !Array.isArray(body.details) &&
    encode(body.details).length <= 2048, 'invalid service details');
  // Fixed price per job, or metered per job, second or named unit (#100, src/metering.mjs).
  checkTerms(body.terms, body.side);
  if (Object.hasOwn(body.details, 'routes')) routeList(body.details.routes);
  // Refund policy for problem reports (#289, spec claims.md#refund-policy): only on offers.
  if (Object.hasOwn(body.details, 'claims')) {
    insist(body.side === 'offer', 'a refund policy is only on offers');
    checkClaimsPolicy(body.details.claims);
  }
  // Seller capacity (#286, spec listings.md#capacity): only on offers.
  if (Object.hasOwn(body.details, 'capacity')) {
    insist(body.side === 'offer', 'capacity is only on offers');
    checkCapacity(body.details.capacity);
  }
  // Fair-use cap on a subscription pass (#149, spec billing.md#fair-use): only on per-period offers.
  if (Object.hasOwn(body.details, 'passJobs')) {
    insist(body.terms.per === 'period', 'passJobs needs a per-period offer');
    integer(body.details.passJobs, 1, MAX_PASS_JOBS, 'offer passJobs');
  }
  return body;
}

// details.claims (#289): { window: 3,600-7,776,000 s after the job's issuedAt, refund: none|discretionary|full }.
export const REFUND_POLICIES = Object.freeze(['none', 'discretionary', 'full']);
export function checkClaimsPolicy(policy) {
  keys(policy, 'window', 'refund');
  integer(policy.window, 3600, 7_776_000, 'claims window');
  insist(REFUND_POLICIES.includes(policy.refund), 'claims refund must be none, discretionary or full');
  return policy;
}

// details.capacity (#286): { concurrent?, available? }, at least one. concurrent = jobs at once (1-1024),
// available = units left to sell in the offer's `per` (0 = sold out).
export const MAX_CAPACITY_CONCURRENT = 1024;
export const MAX_CAPACITY_AVAILABLE = 1e15;
export function checkCapacity(capacity) {
  insist(capacity && typeof capacity === 'object' && !Array.isArray(capacity), 'invalid capacity');
  const members = Object.keys(capacity);
  insist(members.length >= 1 && members.every(m => m === 'concurrent' || m === 'available'), 'capacity takes concurrent and/or available');
  if (Object.hasOwn(capacity, 'concurrent')) integer(capacity.concurrent, 1, MAX_CAPACITY_CONCURRENT, 'capacity concurrent');
  if (Object.hasOwn(capacity, 'available')) integer(capacity.available, 0, MAX_CAPACITY_AVAILABLE, 'capacity available');
  return capacity;
}
// Whether a checked offer says it is sold out.
export function soldOut(offerBody) { return offerBody?.details?.capacity?.available === 0; }

// libp2p peer ID of an Ed25519 key (spec listings.md#libp2p-routes): base58btc of the identity multihash
// 00 24 + protobuf 08 01 12 20 + the 32-byte key. Starts with 12D3KooW. Dependency-free on purpose.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function libp2pPeerID(id) {
  const bytes = Buffer.concat([Buffer.from('002408011220', 'hex'), rawBase64URL(id, 32)]);
  let n = BigInt('0x' + bytes.toString('hex')), out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return '1' + out; // the multihash's leading 00 byte
}

// details.routes shape: 1-4 distinct strings, each a multiaddr of at most 256 bytes ending in /p2p/<peer ID>.
const MAX_ROUTES = 4;
const MAX_ROUTE_BYTES = 256;
function routeList(routes) {
  insist(Array.isArray(routes) && routes.length >= 1 && routes.length <= MAX_ROUTES &&
    new Set(routes).size === routes.length, 'offer routes must be 1-4 distinct addresses');
  for (const route of routes) {
    insist(typeof route === 'string' && Buffer.byteLength(route) <= MAX_ROUTE_BYTES &&
      /^(\/[A-Za-z0-9._~:%-]+)+\/p2p\/[1-9A-HJ-NP-Za-km-z]+$/.test(route), 'invalid offer route');
  }
  return routes;
}

// The routes of a checked offer a buyer may dial: those whose destination is the signer's own peer ID
// (a route naming another peer is dropped, not the offer). Empty when the offer lists none.
export function offerRoutes(env) {
  const routes = env.body.details?.routes;
  if (routes === undefined) return [];
  const own = `/p2p/${libp2pPeerID(env.publicKey)}`;
  return routeList(routes).filter(route => route.endsWith(own) && route.length > own.length);
}

// Sign-side check: every route the seller puts in its own offer must end in its own peer ID.
export function ownRoutes(routes, id) {
  const own = `/p2p/${libp2pPeerID(id)}`;
  for (const route of routeList(routes)) insist(route.endsWith(own) && route.length > own.length, 'offer route must end in the seller\'s own peer ID');
  return routes;
}

// How long a job for this offer may live: the offer's details.maxSeconds, else MAX_JOB_TTL.
export function jobSeconds(offerBody) {
  const seconds = offerBody?.details?.maxSeconds;
  if (seconds === undefined) return MAX_JOB_TTL;
  return integer(seconds, 1, MAX_JOB_SECONDS, 'offer maxSeconds');
}

export function checkJob(env, audience, now = clock(), ttl = MAX_JOB_TTL) {
  const body = verify(env, 'job');
  const detached = Object.hasOwn(body ?? {}, 'inputHash');
  keys(body, 'requestId', 'offerId', 'seller', 'service', 'maxCredits', detached ? 'inputHash' : 'input', 'issuedAt', 'expiresAt');
  if (detached) digest(body.inputHash, 'input hash');
  insist(body.seller === audience, 'wrong seller');
  serviceID(body.service);
  digest(body.offerId, 'offer ID');
  insist(typeof body.requestId === 'string' && /^[a-f0-9]{32}$/.test(body.requestId), 'invalid request ID');
  integer(body.maxCredits, 0, MAX_CREDITS, 'spend cap');
  expiry(body, now, ttl);
  return body;
}
