// x402 facilitator client (#280, #302): optional for `silkbroad x402 --facilitator URL|cdp`. Self-settling stays the
// default. A facilitator verifies a buyer's payment and submits it on chain; the Coinbase (CDP) one is also how an
// endpoint gets listed in the Bazaar (it indexes the bazaar extension of the first call it settles).
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { insist } from '../../src/protocol.mjs';

export const CDP_FACILITATOR = 'https://api.cdp.coinbase.com/platform/v2/x402';

const b64url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

// A CDP API bearer token for one request (what @coinbase/cdp-sdk generateJwt makes), with node:crypto only.
// secret: a PEM EC key (ES256) or a base64 Ed25519 key (64 bytes: seed + public key), as the CDP portal hands out.
export function cdpJwt({ keyId, secret, method, host, path, now = Math.floor(Date.now() / 1000), expiresIn = 120 }) {
  insist(typeof keyId === 'string' && keyId.length > 0 && typeof secret === 'string' && secret.length > 0, 'CDP API key id and secret are required');
  let key, alg;
  if (secret.includes('BEGIN')) {
    key = createPrivateKey(secret.replace(/\\n/g, '\n'));
    alg = 'ES256';
  } else {
    const raw = Buffer.from(secret, 'base64');
    insist(raw.length === 64, 'CDP API key secret must be a PEM EC key or a base64 Ed25519 key');
    key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: raw.subarray(0, 32).toString('base64url'),
      x: raw.subarray(32).toString('base64url') }, format: 'jwk' });
    alg = 'EdDSA';
  }
  const header = { alg, kid: keyId, typ: 'JWT', nonce: randomBytes(16).toString('hex') };
  const claims = { sub: keyId, iss: 'cdp', uris: [method + ' ' + host + path], iat: now, nbf: now, exp: now + expiresIn };
  const input = b64url(header) + '.' + b64url(claims);
  const signature = alg === 'ES256' ? sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }) : sign(null, Buffer.from(input), key);
  return input + '.' + signature.toString('base64url');
}

// { verify(paymentPayload, requirements), settle(paymentPayload, requirements) } against a facilitator's
// POST /verify and /settle. auth(method, url) -> extra headers (cdpAuth for the Coinbase facilitator).
export function facilitatorClient({ url, auth = async () => ({}), fetch: fetchFn = fetch, timeoutMs = 30_000 }) {
  const base = url.replace(/\/+$/, '');
  async function call(op, paymentPayload, paymentRequirements, field) {
    const target = base + '/' + op;
    const res = await fetchFn(target, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', ...await auth('POST', new URL(target)) },
      body: JSON.stringify({ x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements }),
    });
    let data;
    try { data = await res.json(); } catch { data = undefined; }
    insist(data && typeof data === 'object' && field in data, 'facilitator ' + op + ' failed: HTTP ' + res.status);
    return data;
  }
  return {
    url: base,
    verify: (payload, requirements) => call('verify', payload, requirements, 'isValid'),
    settle: (payload, requirements) => call('settle', payload, requirements, 'success'),
  };
}

// auth for facilitatorClient: a fresh CDP bearer token per request plus the correlation header the x402 SDK sends.
export function cdpAuth({ keyId = process.env.CDP_API_KEY_ID, secret = process.env.CDP_API_KEY_SECRET } = {}) {
  insist(keyId && secret, '--facilitator cdp needs CDP_API_KEY_ID and CDP_API_KEY_SECRET in the environment');
  return async (method, target) => ({
    authorization: 'Bearer ' + cdpJwt({ keyId, secret, method, host: target.host, path: target.pathname }),
    'correlation-context': 'sdk_language=typescript,source=x402,source_version=2.1.0',
  });
}

// --facilitator VALUE: "cdp" (Coinbase, keyed from the environment) or an https URL of a keyless facilitator.
export function facilitatorFrom(value, { env = process.env } = {}) {
  if (value === undefined) return undefined;
  if (value === 'cdp') return facilitatorClient({ url: CDP_FACILITATOR, auth: cdpAuth({ keyId: env.CDP_API_KEY_ID, secret: env.CDP_API_KEY_SECRET }) });
  insist(/^https:\/\/[^\s]+$/.test(value) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(value), '--facilitator must be cdp or an https URL');
  return facilitatorClient({ url: value });
}
