// Offline assertions only: this module neither dials endpoints nor installs pins.
import { X509Certificate, sign, verify } from 'node:crypto';
import {
  clock, decode, digest, encode, expiry, insist, integer, keys, peerOrigin,
  publicID, publicKey, sha256,
} from './protocol.mjs';

export const MAX_PEER_CARD_TTL = 300;
export const MAX_PEER_CARD_BYTES = 1024;
const MAX_CERTIFICATE_BYTES = 16 * 1024;
const TYPE = 'silkbroad-peer-card-v1';
const DOMAIN = Buffer.from('SilkBroad peer contact card v1\n');
const FIELDS = ['type', 'publicKey', 'endpoint', 'certificateSHA256', 'issuedAt', 'expiresAt'];

function endpoint(value) {
  peerOrigin(value);
  insist(value.startsWith('https://'), 'peer card requires HTTPS');
  return value;
}
function fingerprint(certificate) {
  insist((typeof certificate === 'string' || Buffer.isBuffer(certificate)) &&
    Buffer.byteLength(certificate) > 0 && Buffer.byteLength(certificate) <= MAX_CERTIFICATE_BYTES,
  'expected bounded certificate bytes');
  return sha256(new X509Certificate(certificate).raw);
}
function signingBytes(unsigned) { return Buffer.concat([DOMAIN, encode(unsigned)]); }
function fields(unsigned, now) {
  keys(unsigned, ...FIELDS);
  insist(unsigned.type === TYPE, 'unknown peer card type');
  publicKey(unsigned.publicKey);
  endpoint(unsigned.endpoint);
  digest(unsigned.certificateSHA256, 'certificate SHA-256');
  integer(now, 1, Number.MAX_SAFE_INTEGER - MAX_PEER_CARD_TTL, 'now');
  expiry(unsigned, now, MAX_PEER_CARD_TTL);
}

// Return canonical bytes, not a new protocol-envelope kind or dial configuration.
export function createPeerCard({ key, endpoint: origin, certificate, now = clock(), ttl = MAX_PEER_CARD_TTL }) {
  integer(ttl, 1, MAX_PEER_CARD_TTL, 'peer card TTL');
  const unsigned = {
    type: TYPE, publicKey: publicID(key), endpoint: endpoint(origin),
    certificateSHA256: fingerprint(certificate), issuedAt: now, expiresAt: now + ttl,
  };
  fields(unsigned, now);
  const bytes = encode({ ...unsigned, signature: sign(null, signingBytes(unsigned), key).toString('base64url') });
  insist(bytes.length <= MAX_PEER_CARD_BYTES, 'peer card too large');
  return bytes;
}

export function checkPeerCard(bytes, { knownKey, expectedEndpoint, certificate, now = clock() } = {}) {
  insist(typeof knownKey === 'string', 'known application key required');
  const trusted = publicKey(knownKey); // Never derive initial trust from the card.
  insist(typeof expectedEndpoint === 'string', 'expected endpoint required');
  endpoint(expectedEndpoint);
  insist(Buffer.isBuffer(bytes), 'expected peer card bytes');
  const card = decode(bytes, MAX_PEER_CARD_BYTES);
  keys(card, ...FIELDS, 'signature');
  const { signature, ...unsigned } = card;
  fields(unsigned, now);
  insist(unsigned.publicKey === knownKey, 'unexpected application key');
  insist(unsigned.endpoint === expectedEndpoint, 'unexpected endpoint');
  insist(unsigned.certificateSHA256 === fingerprint(certificate), 'unexpected certificate');
  insist(typeof signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(signature), 'invalid peer card signature encoding');
  const raw = Buffer.from(signature, 'base64url');
  insist(raw.length === 64 && raw.toString('base64url') === signature, 'invalid peer card signature encoding');
  insist(verify(null, signingBytes(unsigned), trusted, raw), 'invalid peer card signature');
  // Checked metadata only. The caller still chooses whether/when to install.
  return Object.freeze(unsigned);
}
