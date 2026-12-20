// x402 facilitator mode (#302): CDP bearer tokens, the facilitator client, and `x402 --facilitator` (verify before the
// job, settle before the output, Bazaar extension in the 402). The facilitator is a local fake; nothing leaves the host.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { PaymentJournal, typedAuthorization } from './exact.mjs';
import { CDP_FACILITATOR, cdpJwt, facilitatorClient, facilitatorFrom } from './facilitator.mjs';
import { startX402 } from './x402.mjs';

const part = (jwt, i) => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString('utf8'));
const signedPart = jwt => Buffer.from(jwt.split('.').slice(0, 2).join('.'));
const sig = jwt => Buffer.from(jwt.split('.')[2], 'base64url');

test('cdpJwt signs CDP bearer tokens with Ed25519 (base64) and ES256 (PEM) keys', () => {
  const ed = generateKeyPairSync('ed25519');
  const jwk = ed.privateKey.export({ format: 'jwk' });
  const secret = Buffer.concat([Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url')]).toString('base64');
  const jwt = cdpJwt({ keyId: 'key-1', secret, method: 'POST', host: 'api.cdp.coinbase.com', path: '/platform/v2/x402/settle', now: 1000 });
  assert.deepEqual({ ...part(jwt, 0), nonce: undefined }, { alg: 'EdDSA', kid: 'key-1', typ: 'JWT', nonce: undefined });
  assert.match(part(jwt, 0).nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual(part(jwt, 1), { sub: 'key-1', iss: 'cdp', uris: ['POST api.cdp.coinbase.com/platform/v2/x402/settle'], iat: 1000, nbf: 1000, exp: 1120 });
  assert.ok(verify(null, signedPart(jwt), ed.publicKey, sig(jwt)));

  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = ec.privateKey.export({ format: 'pem', type: 'sec1' });
  const jwt2 = cdpJwt({ keyId: 'organizations/o/apiKeys/k', secret: pem.replace(/\n/g, '\\n'), method: 'POST', host: 'h', path: '/p' });
  assert.equal(part(jwt2, 0).alg, 'ES256');
  assert.ok(verify('sha256', signedPart(jwt2), { key: createPublicKey(ec.privateKey), dsaEncoding: 'ieee-p1363' }, sig(jwt2)));

  assert.throws(() => cdpJwt({ keyId: 'k', secret: 'c2hvcnQ=', method: 'POST', host: 'h', path: '/p' }), /PEM EC key or a base64 Ed25519/);
  assert.throws(() => facilitatorFrom('cdp', { env: {} }), /CDP_API_KEY_ID/);
  assert.throws(() => facilitatorFrom('http://evil.example/'), /cdp or an https URL/);
  assert.equal(facilitatorFrom('cdp', { env: { CDP_API_KEY_ID: 'k', CDP_API_KEY_SECRET: secret } }).url, CDP_FACILITATOR);
});

// A fake facilitator over HTTP: records calls, answers verify/settle like the x402 reference facilitator.
async function fakeFacilitator(t, { valid = true, settles = true } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    calls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    const answer = req.url.endsWith('/verify') ? { isValid: valid, ...(valid ? {} : { invalidReason: 'insufficient_funds' }) }
      : settles ? { success: true, transaction: '0x' + 'ab'.repeat(32), network: 'eip155:84532' } : { success: false, errorReason: 'nonce_used' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { calls, url: 'http://127.0.0.1:' + server.address().port + '/x402' };
}

const token = '0x4ed1ff679e295d36aF42a40087878bCE203062AC';
const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey());
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64');
const unb64 = t => JSON.parse(Buffer.from(t, 'base64').toString('utf8'));
const now = () => Math.floor(Date.now() / 1000);
let ran = 0;
const echo = { service: 'text/echo-v1', validate(input) { if (typeof input?.text !== 'string') throw new Error('expected { text }'); },
  async *run(input) { ran++; yield JSON.stringify({ echo: input.text }); } };

async function pay(accepts) {
  const nonce = '0x' + randomBytes(32).toString('hex');
  const authorization = { from: buyer.address, to: accepts.payTo, value: accepts.amount, validAfter: String(now() - 600),
    validBefore: String(now() + 300), nonce };
  const signature = await buyer.signTypedData(typedAuthorization({ chainId: 84532, token, name: accepts.extra.name, version: accepts.extra.version,
    from: buyer.address, to: accepts.payTo, atoms: Number(accepts.amount), validAfter: Number(authorization.validAfter),
    validBefore: Number(authorization.validBefore), nonce }));
  return { 'payment-signature': b64({ x402Version: 2, accepted: accepts, payload: { signature, authorization } }) };
}

async function setup(t, fake) {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-facilitator-'));
  const journal = new PaymentJournal(join(dir, 'journal.sqlite'));
  const server = await startX402({ connector: echo, journal, inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    inputExample: { text: 'hello' }, facilitator: facilitatorClient({ url: fake.url, auth: async (m, u) => ({ authorization: 'Bearer ' + m + ' ' + u.pathname }) }),
    terms: { chainId: 84532, token, name: 'SilkBroad Test Dollar', version: '2', atoms: 2000, payTo: seller.address } });
  t.after(async () => { await server.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = (body, headers = {}) => fetch(server.resourceUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const accepts = unb64((await post({ text: 'x' })).headers.get('payment-required'));
  return { journal, server, post, required: accepts };
}

test('x402 --facilitator: verify before the job, settle before the output, Bazaar extension in the 402', async t => {
  const fake = await fakeFacilitator(t);
  const { journal, server, post, required } = await setup(t, fake);
  assert.deepEqual(required.extensions.bazaar.info, { input: { type: 'http', method: 'POST', bodyType: 'json', body: { text: 'hello' } } });
  assert.deepEqual(required.extensions.bazaar.schema.properties.input.properties.body, { type: 'object', properties: { text: { type: 'string' } } });

  const res = await post({ text: 'hi' }, await pay(required.accepts[0]));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { service: 'text/echo-v1', output: { echo: 'hi' } });
  assert.equal(unb64(res.headers.get('payment-response')).transaction, '0x' + 'ab'.repeat(32));
  assert.deepEqual(fake.calls.map(c => c.path), ['/x402/verify', '/x402/settle']);
  assert.equal(fake.calls[0].auth, 'Bearer POST /x402/verify');
  const sent = fake.calls[1].body;
  assert.equal(sent.x402Version, 2);
  assert.deepEqual(sent.paymentRequirements, required.accepts[0]);
  assert.deepEqual(sent.paymentPayload.extensions, required.extensions);
  assert.equal(sent.paymentPayload.resource.url, server.resourceUrl);
  const [row] = journal.all();
  assert.equal(row.state, 'submitted');
  assert.equal(row.tx_hash, '0x' + 'ab'.repeat(32));
});

test('x402 --facilitator: a refused payment runs no job; a failed settle sends no output and is never self-submitted', async t => {
  const refusing = await fakeFacilitator(t, { valid: false });
  const a = await setup(t, refusing);
  const before = ran;
  const refused = await a.post({ text: 'hi' }, await pay(a.required.accepts[0]));
  assert.equal(refused.status, 402);
  assert.match((await refused.json()).error, /insufficient_funds/);
  assert.equal(ran, before);

  const failing = await fakeFacilitator(t, { settles: false });
  const b = await setup(t, failing);
  const unsettled = await b.post({ text: 'hi' }, await pay(b.required.accepts[0]));
  assert.equal(unsettled.status, 402);
  const body = await unsettled.json();
  assert.match(body.error, /did not settle: nonce_used/);
  assert.equal(body.output, undefined);
  assert.equal(b.journal.all()[0].state, 'signed');
});
