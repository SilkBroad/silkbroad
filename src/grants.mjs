// SPDX-License-Identifier: Apache-2.0
// Sealed access grants (#103). A side-delivery job returns access (an endpoint plus credentials, a
// kubeconfig, an activation code) instead of the service itself. The buyer puts a one-time X25519
// public key in the job input; the seller's node seals the connector's grant to it, so relays, logs and
// anyone who sees the signed stream learn nothing. The receipt's outputHash covers the sealed bytes.
//
// Seal: ephemeral X25519 -> shared secret -> HKDF-SHA256 (salt = both public keys) -> AES-256-GCM.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { MAX_CHUNK } from './inference.mjs';
import { encode, insist } from './protocol.mjs';

export const GRANT_KEY_FIELD = 'grantKey';
export const MAX_GRANT = 2048; // plaintext bytes; sealed output stays inside the default 4 KB output limit
const INFO = Buffer.from('silkbroad/sealed-grant/v1');
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const B64 = /^[A-Za-z0-9_-]+$/;

function raw32(text, what) {
  insist(typeof text === 'string' && text.length === 43 && B64.test(text), what + ' must be 32 bytes base64url');
  return Buffer.from(text, 'base64url');
}
const publicFromRaw = raw => createPublicKey({ key: Buffer.concat([X25519_SPKI, raw]), format: 'der', type: 'spki' });
const rawFromPublic = key => key.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI.length);

// A one-time key pair for one job. `privateKey` is a PEM string the buyer keeps locally.
export function grantKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return { publicKey: rawFromPublic(publicKey).toString('base64url'), privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
}

// Checks a grant the connector produced: a plain object with a kind and a future expiresAt (unix seconds).
export function checkGrant(grant, now = Math.floor(Date.now() / 1000)) {
  insist(grant && typeof grant === 'object' && !Array.isArray(grant), 'grant must be an object');
  insist(typeof grant.kind === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(grant.kind), 'grant needs a kind');
  insist(Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > now, 'grant needs a future expiresAt');
  const bytes = encode(grant);
  insist(bytes.length <= MAX_GRANT, 'grant over ' + MAX_GRANT + ' bytes');
  return bytes;
}

const keyFor = (shared, epk, recipient) => Buffer.from(hkdfSync('sha256', shared, Buffer.concat([epk, recipient]), INFO, 32));

// Seals a grant to the buyer's one-time public key; returns { v, epk, nonce, sealed } (base64url).
export function sealGrant(grant, recipientKey) {
  const plain = checkGrant(grant);
  const recipient = raw32(recipientKey, GRANT_KEY_FIELD);
  const eph = generateKeyPairSync('x25519');
  const epk = rawFromPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(recipient) });
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(shared, epk, recipient), nonce);
  cipher.setAAD(INFO);
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { v: 1, epk: epk.toString('base64url'), nonce: nonce.toString('base64url'), sealed: sealed.toString('base64url') };
}

// Opens a sealed grant with the buyer's private key (PEM); throws on any tampering or wrong key.
export function openGrant(box, privateKeyPem, now) {
  insist(box && typeof box === 'object' && box.v === 1 && Object.keys(box).sort().join() === 'epk,nonce,sealed,v', 'not a sealed grant');
  const epk = raw32(box.epk, 'epk');
  insist(typeof box.nonce === 'string' && B64.test(box.nonce), 'bad nonce');
  insist(typeof box.sealed === 'string' && B64.test(box.sealed), 'bad sealed grant');
  const nonce = Buffer.from(box.nonce, 'base64url');
  const sealed = Buffer.from(box.sealed, 'base64url');
  insist(nonce.length === 12 && sealed.length > 16 && sealed.length <= MAX_GRANT + 16, 'bad sealed grant size');
  const privateKey = createPrivateKey(privateKeyPem);
  const recipient = rawFromPublic(createPublicKey(privateKey));
  const shared = diffieHellman({ privateKey, publicKey: publicFromRaw(epk) });
  const decipher = createDecipheriv('aes-256-gcm', keyFor(shared, epk, recipient), nonce);
  decipher.setAAD(INFO);
  decipher.setAuthTag(sealed.subarray(-16));
  let plain;
  try { plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]); }
  catch { insist(false, 'sealed grant does not open with this key'); }
  const grant = JSON.parse(plain.toString('utf8'));
  checkGrant(grant, now);
  return grant;
}

// Wraps a side-delivery connector's run: the buyer's grantKey is taken out of the input, the
// connector's output is collected as one grant and only the sealed grant leaves the node.
export function sideInput(input) {
  insist(input && typeof input === 'object' && !Array.isArray(input), 'side delivery input must be an object');
  const { [GRANT_KEY_FIELD]: grantKey, ...rest } = input;
  raw32(grantKey, GRANT_KEY_FIELD);
  return { grantKey, rest };
}

export async function* sealedRun(run, input, context) {
  const { grantKey, rest } = sideInput(input);
  let text = '';
  for await (const piece of run(rest, context)) {
    text += piece;
    insist(Buffer.byteLength(text) <= MAX_GRANT, 'grant over ' + MAX_GRANT + ' bytes');
  }
  let grant;
  try { grant = JSON.parse(text); } catch { insist(false, 'side delivery connector must yield one JSON grant'); }
  // Sealed output is ASCII, so fixed-size pieces stay within the node's chunk limit.
  const sealed = JSON.stringify(sealGrant(grant, grantKey));
  for (let i = 0; i < sealed.length; i += MAX_CHUNK) yield sealed.slice(i, i + MAX_CHUNK);
}
