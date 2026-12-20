import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { checkPeerCard, createPeerCard, MAX_PEER_CARD_BYTES, MAX_PEER_CARD_TTL } from '../src/peer-card.mjs';
import { decode, encode, publicID, sign as envelopeSign, verify as envelopeVerify } from '../src/protocol.mjs';

const run = promisify(execFile);
const NOW = 1_800_000_000, ENDPOINT = 'https://127.0.0.1:43191';
const DOMAIN = 'SilkBroad peer contact card v1\n';
let dir, certificateA, certificateB, seller, outsider;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'silkbroad-peer-card-'));
  [seller, outsider] = [0, 1].map(() => generateKeyPairSync('ed25519').privateKey);
  [certificateA, certificateB] = await Promise.all(['a', 'b'].map(async name => {
    const cert = join(dir, name + '.pem');
    await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
      '-subj', '/CN=SilkBroad offline card fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', join(dir, name + '.key'), '-out', cert], { timeout: 5000 });
    return readFile(cert);
  }));
});
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const create = (overrides = {}) => createPeerCard({
  key: seller, endpoint: ENDPOINT, certificate: certificateA, now: NOW, ttl: 60, ...overrides,
});
const check = (bytes, overrides = {}) => checkPeerCard(bytes, {
  knownKey: publicID(seller), expectedEndpoint: ENDPOINT, certificate: certificateA, now: NOW, ...overrides,
});
const altered = (bytes, update) => encode({ ...decode(bytes), ...update });
function signed(unsigned, key = seller, domain = DOMAIN) {
  return encode({ ...unsigned, signature: sign(null,
    Buffer.concat([Buffer.from(domain), encode(unsigned)]), key).toString('base64url') });
}

test('offline canonical card binds the known application key, exact endpoint, DER fingerprint and bounded lifetime', () => {
  const bytes = create(), result = check(bytes);
  assert.ok(bytes.length <= MAX_PEER_CARD_BYTES);
  assert.equal(result.publicKey, publicID(seller));
  assert.equal(result.endpoint, ENDPOINT);
  assert.equal(result.certificateSHA256,
    new X509Certificate(certificateA).fingerprint256.replaceAll(':', '').toLowerCase());
  assert.equal(result.issuedAt, NOW);
  assert.equal(result.expiresAt, NOW + 60);
  assert.ok(Object.isFrozen(result));
  assert.equal(Object.hasOwn(result, 'certificate'), false, 'no certificate installation or dial configuration returned');
  assert.equal(check(bytes, { certificate: certificateA.toString().replaceAll('\n', '\r\n') }).certificateSHA256,
    result.certificateSHA256, 'PEM presentation does not change the DER fingerprint');
  assert.equal(check(createPeerCard({ key: seller, endpoint: ENDPOINT, certificate: certificateA, now: NOW })).expiresAt,
    NOW + MAX_PEER_CARD_TTL);
});

test('verification requires independent identity and endpoint trust; another key cannot authorize rotation', () => {
  const bytes = create();
  assert.throws(() => checkPeerCard(bytes), /known application key required/);
  assert.throws(() => check(bytes, { knownKey: undefined }), /known application key required/);
  assert.throws(() => check(bytes, { expectedEndpoint: undefined }), /expected endpoint required/);
  assert.throws(() => check(bytes, { certificate: undefined }), /bounded certificate bytes/);
  assert.throws(() => check(bytes, { knownKey: publicID(outsider) }), /unexpected application key/);
  assert.throws(() => check(create({ key: outsider })), /unexpected application key/);
  assert.throws(() => check(bytes, { expectedEndpoint: 'https://127.0.0.1:43192' }), /unexpected endpoint/);
  const { signature, ...unsigned } = decode(bytes);
  assert.throws(() => check(signed(unsigned, outsider)), /invalid peer card signature/);
  assert.throws(() => check(altered(bytes, { endpoint: 'https://127.0.0.1:43192' }),
    { expectedEndpoint: 'https://127.0.0.1:43192' }), /invalid peer card signature/);
  for (const origin of ['http://127.0.0.1:43191', 'http://10.77.0.2:43191',
    'https://Example.invalid:43191', 'https://10.77.0.2', 'https://127.0.0.1:0', 'https://127.0.0.1:43191/path']) {
    assert.throws(() => create({ endpoint: origin }), /HTTPS|127\.0\.0\.1:PORT|invalid port/);
  }
});

test('certificate substitution and tampering fail even when subjects match; a signed replacement can be checked offline', () => {
  const first = create(), second = create({ certificate: certificateB, now: NOW + 30 });
  assert.equal(new X509Certificate(certificateA).subject, new X509Certificate(certificateB).subject);
  assert.notEqual(decode(first).certificateSHA256, decode(second).certificateSHA256);
  assert.throws(() => check(first, { certificate: certificateB }), /unexpected certificate/);
  assert.throws(() => check(second, { now: NOW + 30 }), /unexpected certificate/);
  const checked = check(second, { certificate: certificateB, now: NOW + 30 });
  assert.equal(checked.publicKey, publicID(seller));
  assert.equal(checked.endpoint, ENDPOINT);
  assert.throws(() => check(altered(first, { certificateSHA256: decode(second).certificateSHA256 }),
    { certificate: certificateB }), /invalid peer card signature/);
  assert.throws(() => check(altered(first, { signature: 'A'.repeat(86) })), /invalid peer card signature/);
});

test('expiry is exclusive: replay within validity is stateless, but exact bytes and extended replays fail at/after expiry', () => {
  const first = create(), replay = Buffer.from(first);
  assert.deepEqual(check(replay, { now: NOW + 59 }), check(first, { now: NOW + 59 }));
  const replacement = create({ certificate: certificateB, now: NOW + 30 });
  check(replacement, { certificate: certificateB, now: NOW + 31 });
  check(replay, { now: NOW + 31 }); // No revocation or ordering promise during overlap.
  for (const now of [NOW + 60, NOW + 61, NOW + 600]) {
    assert.throws(() => check(replay, { now }), /expired message/);
  }
  assert.throws(() => check(altered(first, { expiresAt: NOW + 300 }), { now: NOW + 100 }), /invalid peer card signature/);
  assert.throws(() => check(create({ now: NOW + 6 })), /invalid issuedAt/);
  check(create({ now: NOW + 5 })); // Same five-second issuance skew as the local protocol helpers.
  for (const ttl of [0, -1, MAX_PEER_CARD_TTL + 1, 1.5]) assert.throws(() => create({ ttl }), /invalid peer card TTL/);
  for (const now of [0, NaN, Number.MAX_SAFE_INTEGER]) assert.throws(() => create({ now }), /invalid now/);
  const { signature, ...unsigned } = decode(first);
  assert.throws(() => check(signed({ ...unsigned, expiresAt: NOW + MAX_PEER_CARD_TTL + 1 })), /invalid expiresAt/);
});

test('bounded canonical bytes reject ambiguous encodings, unknown fields/types and malformed signatures/certificates', () => {
  const bytes = create();
  assert.throws(() => check(decode(bytes)), /expected peer card bytes/);
  assert.throws(() => check(Buffer.concat([bytes, Buffer.from('\n')])), /non-canonical JSON/);
  assert.throws(() => check(Buffer.from('{"type":"duplicate",' + bytes.toString().slice(1))), /non-canonical JSON/);
  assert.throws(() => check(Buffer.alloc(MAX_PEER_CARD_BYTES + 1)), /message too large/);
  assert.throws(() => check(altered(bytes, { registry: 'https://example.invalid' })), /unexpected or missing fields/);
  assert.throws(() => check(altered(bytes, { type: 'silkbroad-peer-card-v2' })), /unknown peer card type/);
  for (const signature of ['', 'A'.repeat(85), 'A'.repeat(86) + '=', '!'.repeat(86), 'A'.repeat(85) + 'B']) {
    assert.throws(() => check(altered(bytes, { signature })), /invalid peer card signature encoding/);
  }
  assert.throws(() => check(altered(bytes, { certificateSHA256: 'FF'.repeat(32) })), /invalid certificate SHA-256/);
  assert.throws(() => create({ certificate: Buffer.alloc(16 * 1024 + 1) }), /bounded certificate bytes/);
  assert.throws(() => create({ certificate: 'not a certificate' }));
});

test('contact cards use a separate signature domain and cannot become existing wire envelopes', () => {
  const bytes = create(), { signature, ...unsigned } = decode(bytes);
  assert.throws(() => check(signed(unsigned, seller, 'SilkBroad protocol envelope v1\n')), /invalid peer card signature/);
  assert.throws(() => envelopeVerify(decode(bytes), 'listing', publicID(seller)), /unexpected or missing fields/);
  assert.throws(() => check(encode(envelopeSign('report', unsigned, seller))), /unexpected or missing fields/);
});
