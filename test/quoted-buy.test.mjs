import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeJob } from '../src/buyer.mjs';
import { DIGEST_SERVICE, digestService } from '../src/digest-service.mjs';
import { startNode, MAX_QUOTED_JOB } from '../src/node.mjs';
import {
  clock, encode, envelopeID, MAX_MESSAGE, publicID, sha256, sign, verify,
} from '../src/protocol.mjs';
import { createQuote } from '../src/quotes.mjs';
import { createQuoteAcceptance } from '../src/quote-acceptance.mjs';
import { getJSON, JOBS, LISTINGS, readJSON, sendJSON } from '../src/transport.mjs';

const invoke = promisify(execFile);
const entry = fileURLToPath(new URL('../scripts/quoted-buy.mjs', import.meta.url));
const failure = 'quoted-buy: verification or dispatch failed; do not retry an unresolved job\n';
let root, goodTLS, wrongTLS, badSAN;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'silkbroad-quoted-buy-'));
  [goodTLS, wrongTLS, badSAN] = await Promise.all([
    ['seller', 'IP:127.0.0.1'], ['unrelated', 'IP:127.0.0.1'], ['bad-san', 'DNS:localhost'],
  ].map(async ([name, san]) => {
    const certFile = join(root, name + '.pem'), keyFile = join(root, name + '.key');
    await invoke('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
      '-subj', '/CN=SilkBroad quoted buy fixture', '-addext', 'subjectAltName=' + san,
      '-keyout', keyFile, '-out', certFile], { timeout: 5000 });
    return { certFile, cert: await readFile(certFile), key: await readFile(keyFile) };
  }));
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function fixture(t, { tls = goodTLS, fake = false } = {}) {
  const dir = await mkdtemp(join(root, 'case-'));
  const buyerKey = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const buyer = publicID(buyerKey), seller = publicID(sellerKey), other = publicID(otherKey);
  const buyerNode = await startNode({
    key: buyerKey, listen: '127.0.0.1:0', peers: [], demand: 'Synthetic quoted digest',
    bidMax: 5, bidTarget: { service: DIGEST_SERVICE },
  });
  t.after(() => buyerNode.stop());
  const counts = { validate: 0, stream: 0 }, requests = [], received = [];
  let mode = 'partial', offer, origin;
  const adapter = {
    ...digestService,
    validate(input) { counts.validate++; digestService.validate(input); },
    async *stream(input, signal) { counts.stream++; yield* digestService.stream(input, signal); },
  };
  if (!fake) {
    const node = await startNode({
      key: sellerKey, listen: '127.0.0.1:0', price: 3, adapter, requireQuote: true,
      peers: [{ id: buyer, origin: buyerNode.origin }], tls: { cert: tls.cert, key: tls.key },
    });
    origin = node.origin;
    t.after(() => node.stop());
    [offer] = await getJSON(origin, LISTINGS, undefined, undefined, tls.cert);
  } else {
    const server = createServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.3' }, async (req, res) => {
      requests.push({ method: req.method, path: req.url });
      try {
        if (req.url !== JOBS || req.method !== 'POST') { sendJSON(res, 404, { error: 'not_found' }); return; }
        const payload = await readJSON(req, MAX_QUOTED_JOB);
        received.push(payload);
        if (mode === 'reject') { sendJSON(res, 400, { error: 'synthetic rejection' }); return; }
        if (mode === 'reset') { req.socket.destroy(); return; }
        const requestHash = envelopeID(payload.job), text = 'synthetic response';
        const chunk = sign('chunk', {
          requestHash: mode === 'wrong-request' ? '0'.repeat(64) : requestHash, seq: 0, text,
        }, sellerKey);
        const receipt = sign('receipt', {
          requestHash, seq: 1,
          outputHash: mode === 'bad-hash' ? '0'.repeat(64) : sha256(Buffer.from(text)),
          simulatedCharged: mode === 'over-cap' ? 5 : mode === 'wrong-price' ? 2 : 3,
          settlement: 'local-simulation-only',
        }, mode === 'wrong-signer' ? otherKey : sellerKey);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(encode(chunk).toString() + '\n');
        if (mode !== 'partial') res.write(encode(receipt).toString() + '\n');
        if (mode === 'extra') res.write(encode(chunk).toString() + '\n');
        res.end();
      } catch { if (!res.headersSent) sendJSON(res, 400, { error: 'invalid_fixture_request' }); else res.destroy(); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    origin = 'https://127.0.0.1:' + server.address().port;
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const issuedAt = clock();
    offer = sign('listing', {
      origin, side: 'offer', service: DIGEST_SERVICE,
      terms: { unit: 'simulated-credit/job', price: 3 },
      details: { ...digestService.details, quoteRequired: true, quoteAcceptanceRequired: true },
      issuedAt, expiresAt: issuedAt + 120,
    }, sellerKey);
  }
  const [demand] = await getJSON(buyerNode.origin, LISTINGS);
  const file = async (name, bytes) => {
    const path = join(dir, name); await writeFile(path, bytes, { mode: 0o600 }); return path;
  };
  const attempts = join(dir, 'network-attempts'), guard = join(dir, 'no-network.mjs');
  await writeFile(guard, [
    "import { Server, Socket } from 'node:net'; import dgram from 'node:dgram';",
    "import { appendFileSync } from 'node:fs';",
    'const block = () => { appendFileSync(' + JSON.stringify(attempts) + ", 'attempt\\n'); throw new Error('unexpected network attempt'); };",
    'Server.prototype.listen = block; Socket.prototype.connect = block; dgram.createSocket = block;',
  ].join('\n'));
  const run = (args, blockNetwork = false) => invoke(process.execPath,
    [...(blockNetwork ? ['--import', guard] : []), entry, ...args], { timeout: 6000, maxBuffer: 128 * 1024 });
  const rejects = async (args, blockNetwork = false) => {
    await assert.rejects(run(args, blockNetwork), error => {
      assert.equal(error.code, 1); assert.equal(error.stdout, ''); assert.equal(error.stderr, failure); return true;
    });
    if (blockNetwork) await assert.rejects(access(attempts), { code: 'ENOENT' });
  };
  const prepare = async (records = {}) => {
    const quote = records.quote ?? createQuote({ demand, offer, key: sellerKey, buyer });
    const job = records.job ?? makeJob(offer, buyerKey, 4, { text: 'abc' });
    const payload = { demand, offer, quote, job, ...records };
    payload.acceptance ??= createQuoteAcceptance({ ...payload, key: buyerKey, buyer, seller });
    const paths = {};
    for (const [name, env] of Object.entries(payload)) {
      paths[name] = await file(name + '.json', encode(env)); // Inputs are exactly canonical bytes.
    }
    const args = ['--buyer', buyer, '--peer', seller + '@' + origin, '--certificate', tls.certFile,
      ...Object.entries(paths).flatMap(([name, path]) => ['--' + name, path]), '--cap', '4'];
    return { payload, paths, args };
  };
  return { dir, buyer, seller, other, buyerKey, sellerKey, otherKey, origin, offer, demand, counts,
    run, rejects, prepare, file, requests, received, set mode(value) { mode = value; } };
}
function replace(args, name, value) {
  const updated = [...args]; updated[updated.indexOf('--' + name) + 1] = value; return updated;
}
function acceptanceFor(payload, key) {
  const unsigned = { version: 1, kind: 'quote-acceptance', publicKey: publicID(key),
    body: { quoteId: envelopeID(payload.quote), jobId: envelopeID(payload.job) } };
  return { ...unsigned, signature: edSign(null, Buffer.concat([
    Buffer.from('SilkBroad quote acceptance v1\n'), encode(unsigned),
  ]), key).toString('base64url') };
}

test('quoted-buy process trades through the real acceptance-required seller over pinned TLS 1.3', async t => {
  const f = await fixture(t), { payload, args } = await f.prepare();
  assert.notEqual(f.buyer, f.seller);
  const pin = await readFile(goodTLS.certFile);
  const result = await f.run(args);
  assert.equal(result.stderr, '');
  const frames = result.stdout.trimEnd().split('\n').map(JSON.parse);
  assert.equal(frames.length, 2);
  const chunk = verify(frames[0], 'chunk', f.seller), receipt = verify(frames[1], 'receipt', f.seller);
  assert.equal(chunk.text, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(chunk.requestHash, envelopeID(payload.job));
  assert.deepEqual(receipt, {
    requestHash: envelopeID(payload.job), seq: 1, outputHash: sha256(Buffer.from(chunk.text)),
    simulatedCharged: 3, settlement: 'local-simulation-only',
  });
  assert.deepEqual(f.counts, { validate: 1, stream: 1 });
  assert.deepEqual(await readFile(goodTLS.certFile), pin, 'command never replaces an operator pin');
  await f.rejects(args); // Known completed job: existing replay rejection, no second execution.
  assert.equal(f.counts.stream, 1);
});

test('entrypoint rejects identity, endpoint, original-record and cap mismatches before connecting', async t => {
  const f = await fixture(t), { payload, args } = await f.prepare();
  for (const changed of [
    replace(args, 'buyer', f.other),
    replace(args, 'peer', f.other + '@' + f.origin),
    replace(args, 'peer', f.seller + '@https://127.0.0.1:1'),
    replace(args, 'peer', f.seller + '@' + f.origin.replace('https:', 'http:')),
    replace(args, 'peer', f.seller + '@https://example.invalid:443'),
    replace(args, 'cap', '3'), // Signed cap is 4 even though the price is 3.
    replace(args, 'cap', '4.0'),
    [...args, '--cap', '4'],
    [...args, '--preflight'],
  ]) await f.rejects(changed, true);
  const job = makeJob(f.offer, f.buyerKey, 4, { text: 'different synthetic input' });
  const quote = createQuote({ demand: f.demand, offer: f.offer, key: f.sellerKey,
    buyer: f.buyer, expiresAt: payload.quote.body.expiresAt - 1 });
  for (const [field, value] of [
    ['demand', sign('listing', { ...f.demand.body, details: { requirements: 'different synthetic demand' } }, f.buyerKey)],
    ['job', job], ['quote', quote], ['acceptance', acceptanceFor(payload, f.otherKey)],
    ['offer', sign('listing', { ...f.offer.body, details: { quoteRequired: true } }, f.sellerKey)],
  ]) await f.rejects(replace(args, field, await f.file('wrong-' + field + '.json', encode(value))), true);
  const withoutAcceptance = [...args], i = withoutAcceptance.indexOf('--acceptance');
  withoutAcceptance.splice(i, 2);
  await f.rejects(withoutAcceptance, true);
  assert.deepEqual(f.counts, { validate: 0, stream: 0 });
});

test('local files and expired scope are bounded and fail before any network operation', async t => {
  const f = await fixture(t), { payload, args } = await f.prepare();
  for (const [field, bytes] of [
    ['quote', Buffer.from(JSON.stringify(payload.quote))],
    ['job', Buffer.concat([encode(payload.job), Buffer.from('\n\n')])],
    ['acceptance', Buffer.alloc(MAX_MESSAGE + 2)],
    ['certificate', Buffer.alloc(16 * 1024 + 1)],
    ['certificate', Buffer.from('not a certificate')],
  ]) await f.rejects(replace(args, field, await f.file('invalid-' + field, bytes)), true);
  await f.rejects(replace(args, 'demand', f.dir), true);
  const now = clock() - 60;
  const demand = sign('listing', { ...f.demand.body, issuedAt: now, expiresAt: now + 120 }, f.buyerKey);
  const offer = sign('listing', { ...f.offer.body, issuedAt: now, expiresAt: now + 120 }, f.sellerKey);
  const quote = createQuote({ demand, offer, key: f.sellerKey, buyer: f.buyer, now });
  const job = makeJob(offer, f.buyerKey, 4, { text: 'expired synthetic input' }, { now });
  const acceptance = createQuoteAcceptance({ demand, offer, quote, job, key: f.buyerKey,
    buyer: f.buyer, seller: f.seller, now });
  const expired = await f.prepare({ demand, offer, quote, job, acceptance });
  await f.rejects(expired.args, true);
  const help = await f.run(['--help'], true);
  assert.match(help.stdout, /Quoted local buy/); assert.equal(help.stderr, '');
  assert.deepEqual(f.counts, { validate: 0, stream: 0 });
});

test('supplied TLS pin and loopback certificate identity are both mandatory', async t => {
  const f = await fixture(t), { args } = await f.prepare();
  await f.rejects(replace(args, 'certificate', wrongTLS.certFile));
  assert.deepEqual(f.counts, { validate: 0, stream: 0 });
  const bad = await fixture(t, { tls: badSAN, fake: true });
  bad.mode = 'complete'; // This endpoint would return a valid signed stream if TLS were bypassed.
  const prepared = await bad.prepare();
  await bad.rejects(prepared.args);
  assert.deepEqual(bad.requests, [], 'wrong subject fails before any HTTP request');
});

test('failed or forged TLS responses emit no buffered output and dispatch exactly once per supplied job', async t => {
  const f = await fixture(t, { fake: true });
  for (const mode of ['partial', 'bad-hash', 'wrong-request', 'over-cap', 'wrong-price', 'wrong-signer', 'extra', 'reject', 'reset']) {
    f.mode = mode;
    const { payload, args } = await f.prepare();
    const before = f.requests.length;
    await f.rejects(args);
    assert.deepEqual(f.requests.slice(before), [{ method: 'POST', path: JOBS }], mode);
    assert.deepEqual(f.received.at(-1), payload);
  }
});
