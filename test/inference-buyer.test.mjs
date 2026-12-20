import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buyInference, buildInferenceInput, CHAT_SERVICE, createInferenceCatalog, inferenceBudget, listInferenceOffers,
  refreshInferenceCatalog, UnconfirmedInference,
} from '../src/inference-buyer.mjs';
import { makeJob, requestJob, NoEligibleOffer } from '../src/buyer.mjs';
import { LLAMA_SERVICE, OLLAMA_SERVICE } from '../src/inference.mjs';
import { clock, decode, encode, envelopeID, publicID, sha256, sign, verify } from '../src/protocol.mjs';

// Public RFC 8032 test-vector seeds, NOT credentials. No key generation, key
// files, wallet, real identities, actual sockets or model requests are used.
const SEEDS = [
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
  '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb0',
  'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
];
function fixtureKeys() {
  return SEEDS.map(seed => createPrivateKey({ type: 'pkcs8', format: 'der',
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]) }));
}
const [sellerA, sellerB, buyer] = fixtureKeys();
const peers = [
  { id: publicID(sellerA), origin: 'http://127.0.0.1:41001' },
  { id: publicID(sellerB), origin: 'http://127.0.0.1:41002' },
];
function listing(index, { price = index === 0 ? 3 : 2, details = {}, body = {}, nonce = 'a' } = {}) {
  const now = clock();
  return sign('listing', {
    side: 'offer', service: LLAMA_SERVICE, origin: peers[index].origin,
    terms: { unit: 'simulated-credit/job', price }, issuedAt: now, expiresAt: now + 120,
    details: { model: 'fixture-model', execution: 'llama-cpp-loopback',
      modelDigest: 'a'.repeat(64), maxTokens: 32, temperature: 0, contextTokens: 512,
      offerNonce: nonce.repeat(32), ...details }, ...body,
  }, [sellerA, sellerB][index]);
}
function catalog({ offers = [listing(0), listing(1)], budget = 12, ...rest } = {}) {
  return createInferenceCatalog({ offers, budget, peers, key: buyer, service: LLAMA_SERVICE, ...rest });
}
function args(c, sellerKey = peers[0].id, patch = {}) {
  return { catalog: c, model: 'fixture-model', messages: [{ role: 'user', content: 'Synthetic greeting.' }],
    maxTokens: 32, maxPrice: 4, sellerKey, ...patch };
}
const CHAT_MODEL = 'qwen2.5-1.5b-instruct-q4_0';
const CHAT_DETAILS = {
  model: CHAT_MODEL, modelRevision: '91cad51170dc346986eccefdc2dd33a9da36ead9',
  weightsSha256: 'dcd819ff094852c38faba6873d8ff0c9d51eadb2844539e52042ae5d647bbfdb',
  quantization: 'Q4_0', execution: 'llama-cpp-loopback', interface: 'silkbroad-chat-completions/v1',
  streaming: false, maxTokens: 128, maxMessages: 8, maxMessagesBytes: 4500,
  maxConcurrentJobs: 1, sharedDaemon: false, localTestOnly: true,
};
function chatListing(index, { price = index === 0 ? 3 : 5, details = {} } = {}) {
  const now = clock();
  return sign('listing', { side: 'offer', service: CHAT_SERVICE, origin: peers[index].origin,
    terms: { unit: 'simulated-credit/job', price }, issuedAt: now, expiresAt: now + 120,
    details: { ...CHAT_DETAILS, ...details } }, [sellerA, sellerB][index]);
}
function chatCatalog(options = {}) {
  return catalog({ offers: [chatListing(0), chatListing(1)], service: CHAT_SERVICE,
    modelDigest: CHAT_DETAILS.weightsSha256, ...options });
}
function chatArgs(c, sellerKey = peers[0].id, patch = {}) {
  return args(c, sellerKey, { model: CHAT_MODEL, maxTokens: 32, maxPrice: 5,
    messages: [{ role: 'user', content: 'Synthetic chat greeting.' }], ...patch });
}
function responseFor(job, key, price, mode = 'valid') {
  const requestHash = envelopeID(job), chat = job.body.service === 'inference/chat-v1';
  let output;
  if (chat) {
    const completion = { id: 'chatcmpl-fixture', object: 'chat.completion', created: clock(),
      model: mode === 'wrong-chat-model' ? 'unrequested-model' : job.body.input.model,
      choices: [{ index: 0, message: { role: 'assistant',
        content: 'synthetic: ' + job.body.input.messages.at(-1).content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: Math.min(3, job.body.input.maxTokens),
        total_tokens: 11 + Math.min(3, job.body.input.maxTokens) } };
    if (mode === 'bad-chat-usage') completion.usage.total_tokens = 999;
    output = mode === 'bad-chat-json' ? '{invalid-completion' : encode(completion).toString();
  } else output = 'synthetic: ' + job.body.input.prompt;
  const chars = [...output], chunks = [];
  for (let i = 0; i < chars.length; i += 64)
    chunks.push(sign('chunk', { requestHash, seq: chunks.length, text: chars.slice(i, i + 64).join('') }, key));
  let receipt = sign('receipt', { requestHash, seq: chunks.length, outputHash: sha256(Buffer.from(output)),
    simulatedCharged: price, settlement: 'local-simulation-only' }, key);
  if (mode === 'wrong-seller') receipt = sign('receipt', receipt.body, key === sellerA ? sellerB : sellerA);
  if (mode === 'wrong-request') receipt = sign('receipt', { ...receipt.body, requestHash: '0'.repeat(64) }, key);
  if (mode === 'wrong-output') receipt = sign('receipt', { ...receipt.body, outputHash: '0'.repeat(64) }, key);
  if (mode === 'over-cap') receipt = sign('receipt', { ...receipt.body, simulatedCharged: job.body.maxCredits + 1 }, key);
  if (mode === 'wrong-price') receipt = sign('receipt', { ...receipt.body, simulatedCharged: 1 }, key);
  const frames = mode === 'partial' ? chunks : [...chunks, receipt];
  const response = Readable.from(frames.map(frame => Buffer.concat([encode(frame), Buffer.from('\n')])));
  response.statusCode = 200; response.headers = { 'content-type': 'application/x-ndjson' };
  return response;
}
function intercepted(t, { mode = 'valid', prices = [3, 2], deferred = false } = {}) {
  const requests = [], timeouts = [], pending = [];
  t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('actual sockets forbidden in buyer unit controls'); });
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return new AbortController().signal; });
  t.mock.method(http, 'request', (options, callback) => {
    const request = new EventEmitter();
    request.end = bytes => {
      const job = decode(bytes), index = Number(options.port) === 41001 ? 0 : 1;
      assert.equal(options.hostname, '127.0.0.1'); assert.equal(options.path, '/v1/jobs'); assert.equal(options.method, 'POST');
      requests.push({ options, job });
      const finish = () => {
        if (mode === 'connection-error') request.emit('error', new Error('synthetic connection loss'));
        else callback(responseFor(job, [sellerA, sellerB][index], prices[index], mode));
      };
      if (deferred) pending.push(finish); else queueMicrotask(finish);
    };
    return request;
  });
  return { requests, timeouts, finish: () => pending.splice(0).forEach(f => f()) };
}
test('declared offers are comparable and sorted independent of input order without dispatch', () => {
  const offers = [listing(0), listing(1)];
  const c = catalog({ offers });
  const a = listInferenceOffers({ catalog: c, model: 'fixture-model', maxTokens: 32, maxPrice: 4 });
  const b = listInferenceOffers({ catalog: catalog({ offers: offers.toReversed() }), model: 'fixture-model', maxTokens: 32, maxPrice: 4 });
  assert.deepEqual(a, b); assert.deepEqual(a.map(v => v.price), [2, 3]);
  assert.equal(a[0].comparisonKey, a[1].comparisonKey);
  assert.equal(a[0].modelIdentity.modelDigest, 'a'.repeat(64));
  assert.equal(a[0].identityAuthority, 'seller-signed-claim-not-weight-or-quality-proof');
  assert.equal(inferenceBudget(c).reservedCap, 0);
});
test('explicitly chosen independent sellers receive identical existing input and cap; signatures and ordinary receipts verify', async t => {
  const io = intercepted(t), c = catalog({ modelDigest: 'a'.repeat(64) });
  const a = await buyInference(args(c, peers[0].id));
  const b = await buyInference(args(c, peers[1].id));
  assert.equal(a.seller, peers[0].id); assert.equal(b.seller, peers[1].id); // No automatic cheaper-seller selection.
  assert.equal(io.requests.length, 2);
  assert.deepEqual(io.requests[0].job.body.input, { prompt: 'Synthetic greeting.' });
  assert.deepEqual(io.requests[0].job.body.input, io.requests[1].job.body.input);
  assert.deepEqual(io.requests.map(r => r.job.body.maxCredits), [4, 4]);
  assert.deepEqual(io.timeouts, [25000, 25000]);
  for (const result of [a, b]) {
    assert.equal(result.request.body.offerId, result.listingId);
    assert.equal(result.request.body.seller, result.seller);
    assert.equal(envelopeID(result.request), result.requestHash);
    assert.equal(verify(result.request, 'job', publicID(buyer)).input.prompt, 'Synthetic greeting.');
    assert.equal(verify(result.receipt, 'receipt', result.seller).requestHash, result.requestHash);
    assert.equal(result.receiptHash, envelopeID(result.receipt));
    assert.equal(result.completion.choices[0].message.content, 'synthetic: Synthetic greeting.');
    assert.equal(result.completion.choices[0].finish_reason, null);
    assert.equal(result.completion.usage, null);
    assert.equal(result.compatibility.qualityEstablished, false);
    assert.equal(result.compatibility.modelWeightsEstablished, false);
  }
  assert.deepEqual(inferenceBudget(c), { unit: 'simulated-credit/job', budget: 12, confirmedSimulatedSpend: 5,
    reservedCap: 0, available: 7, inFlight: false, unconfirmed: false, durable: false });
});
test('selection is explicit, model-specific and deterministic even across duplicate-price listing order', async t => {
  const io = intercepted(t), first = listing(0, { nonce: 'a' }), second = listing(0, { nonce: 'b' });
  const expected = [envelopeID(first), envelopeID(second)].sort()[0];
  for (const offers of [[first, second], [second, first]]) {
    const result = await buyInference(args(catalog({ offers })));
    assert.equal(result.listingId, expected);
  }
  assert.equal(io.requests.length, 2);
  const bad = args(catalog()); delete bad.sellerKey;
  await assert.rejects(buyInference(bad));
  await assert.rejects(buyInference(args(catalog(), publicID(buyer))), /pinned peer/);
  await assert.rejects(buyInference(args(catalog(), peers[0].id, { model: 'other-model' })), NoEligibleOffer);
  assert.equal(io.requests.length, 2);
});
test('unsupported chat shape and arbitrary token controls refuse before dispatch or reservation', async t => {
  const io = intercepted(t), c = catalog();
  for (const patch of [
    { messages: [] }, { messages: [{ role: 'system', content: 'x' }] },
    { messages: [{ role: 'user', content: 'x', extra: true }] },
    { messages: [{ role: 'user', content: 'x' }, { role: 'user', content: 'y' }] },
    { messages: [{ role: 'user', content: [] }] }, { messages: [{ role: 'user', content: '' }] },
    { messages: [{ role: 'user', content: 'é'.repeat(257) }] }, { maxTokens: 31 }, { maxTokens: 33 },
    { maxPrice: -1 }, { maxPrice: 1.5 }, { stream: false }, { temperature: 0 },
  ]) await assert.rejects(buyInference(args(c, peers[0].id, patch)));
  assert.equal(io.requests.length, 0);
  assert.equal(inferenceBudget(c).reservedCap, 0);
  assert.equal(inferenceBudget(c).confirmedSimulatedSpend, 0);
});
test('Ollama uses its fixed native 128 cap and existing compatible 25-second finite bound', async t => {
  const io = intercepted(t);
  const ad = listing(0, { body: { service: OLLAMA_SERVICE }, details: {
    model: 'fixture:small', execution: 'ollama-loopback', maxTokens: 128, contextTokens: 2048 } });
  const c = catalog({ offers: [ad], service: OLLAMA_SERVICE });
  const result = await buyInference(args(c, peers[0].id, { model: 'fixture:small', maxTokens: 128 }));
  assert.equal(result.modelIdentity.execution, 'ollama-loopback');
  assert.deepEqual(io.timeouts, [25000]);
  assert.deepEqual(io.requests[0].job.body.input, { prompt: 'Synthetic greeting.' });
  assert.throws(() => catalog({ service: 'inference/unsupported-v1' }), /unsupported inference service/);
});
test('generic requestJob timeout remains five seconds; adapter does not relax generic defaults', async t => {
  const io = intercepted(t);
  const ad = listing(0, { body: { service: 'inference/test-v1' } });
  const job = makeJob(ad, buyer, 4, { prompt: 'generic control' });
  await requestJob(peers[0], ad, job);
  assert.deepEqual(io.timeouts, [5000]);
});
test('untrusted, stale, wrong-origin, mismatched and quote-required offers never dispatch', async t => {
  const io = intercepted(t);
  const now = clock();
  const cases = [
    listing(0, { body: { expiresAt: now - 1, issuedAt: now - 2 } }),
    listing(0, { body: { origin: peers[1].origin } }),
    listing(0, { details: { model: 'different-model' } }),
    listing(0, { details: { execution: 'different-engine' } }),
    listing(0, { details: { maxTokens: 64 } }),
    listing(0, { details: { temperature: 1 } }),
    listing(0, { details: { quoteRequired: true } }),
    listing(0, { details: { quoteAcceptanceRequired: true } }),
    listing(0, { details: { modelDigest: 'b'.repeat(64) } }),
    listing(0, { price: 5 }),
    { ...listing(0), signature: 'a'.repeat(86) },
  ];
  for (const ad of cases) {
    const c = catalog({ offers: [ad], modelDigest: 'a'.repeat(64) });
    await assert.rejects(buyInference(args(c)), NoEligibleOffer);
    assert.equal(inferenceBudget(c).reservedCap, 0);
  }
  assert.equal(io.requests.length, 0);
});
test('different advertised weight/context claims are not reported as the same comparison group', () => {
  const ads = [listing(0), listing(1, { details: { modelDigest: 'b'.repeat(64), contextTokens: 1024 } })];
  const rows = listInferenceOffers({ catalog: catalog({ offers: ads }), model: 'fixture-model', maxTokens: 32, maxPrice: 4 });
  assert.notEqual(rows[0].comparisonKey, rows[1].comparisonKey);
});
test('reserve the full authorized cap, serialize in-flight work, and preserve spend across refresh', async t => {
  const io = intercepted(t, { deferred: true }), c = catalog();
  const pending = buyInference(args(c));
  assert.equal(io.requests.length, 1);
  assert.equal(inferenceBudget(c).reservedCap, 4);
  assert.equal(inferenceBudget(c).inFlight, true);
  await assert.rejects(buyInference(args(c, peers[1].id)), /active/);
  assert.throws(() => refreshInferenceCatalog(c, [listing(0)]), /active/);
  io.finish(); await pending;
  assert.equal(inferenceBudget(c).confirmedSimulatedSpend, 3);
  refreshInferenceCatalog(c, [listing(0), listing(1)]);
  assert.equal(inferenceBudget(c).confirmedSimulatedSpend, 3);
  assert.equal(inferenceBudget(c).available, 9);
  assert.equal(io.requests.length, 1);
});
test('insufficient full-cap budget refuses before dispatch even if the offer itself is cheaper', async t => {
  const io = intercepted(t), c = catalog({ budget: 3 });
  await assert.rejects(buyInference(args(c)), /unreserved/);
  assert.equal(io.requests.length, 0); assert.equal(inferenceBudget(c).reservedCap, 0);
  await buyInference(args(c, peers[0].id, { maxPrice: 3 }));
  assert.equal(inferenceBudget(c).available, 0);
  await assert.rejects(buyInference(args(c, peers[1].id, { maxPrice: 2 })), /unreserved/);
  assert.equal(io.requests.length, 1);
});
test('every dispatch uncertainty retains full cap and blocks retry/switch/refresh with no fallback', async t => {
  for (const mode of ['partial', 'wrong-seller', 'wrong-request', 'wrong-output', 'over-cap', 'wrong-price', 'connection-error']) {
    const io = intercepted(t, { mode }), c = catalog();
    const error = await buyInference(args(c)).then(() => null, e => e);
    assert(error instanceof UnconfirmedInference);
    assert.equal(error.evidence.seller, peers[0].id);
    assert.equal(error.budget.reservedCap, 4); assert.equal(error.budget.available, 8);
    assert.equal(error.budget.unconfirmed, true);
    await assert.rejects(buyInference(args(c, peers[1].id)), /unconfirmed/);
    assert.throws(() => refreshInferenceCatalog(c, [listing(1)]), /unconfirmed/);
    assert.equal(io.requests.length, 1);
    t.mock.restoreAll();
  }
});
test('zero-cap uncertainty also blocks repeat work without inventing a zero-risk completion', async t => {
  const io = intercepted(t, { mode: 'partial', prices: [0, 0] });
  const c = catalog({ offers: [listing(0, { price: 0 })], budget: 0 });
  await assert.rejects(buyInference(args(c, peers[0].id, { maxPrice: 0 })), UnconfirmedInference);
  assert.equal(inferenceBudget(c).reservedCap, 0); assert.equal(inferenceBudget(c).unconfirmed, true);
  await assert.rejects(buyInference(args(c, peers[0].id, { maxPrice: 0 })), /unconfirmed/);
  assert.equal(io.requests.length, 1);
});
test('catalog input mutation cannot change pinned offers, peers, price or identity after construction', async t => {
  const io = intercepted(t), ads = [listing(0)], externalPeers = structuredClone(peers);
  const c = createInferenceCatalog({ offers: ads, peers: externalPeers, key: buyer, budget: 4, service: LLAMA_SERVICE });
  ads[0].body.terms.price = 0; externalPeers[0].origin = peers[1].origin;
  const result = await buyInference(args(c));
  assert.equal(result.price, 3); assert.equal(io.requests[0].options.port, '41001');
});
test('bad peer/certificate/service/catalog configurations fail before any dispatch', () => {
  assert.throws(() => catalog({ peers: [peers[0], peers[0]] }));
  assert.throws(() => catalog({ peers: [{ ...peers[0], origin: 'http://example.invalid:80' }] }));
  assert.throws(() => catalog({ peers: [{ ...peers[0], origin: 'https://127.0.0.1:41001' }] }));
  assert.throws(() => catalog({ peers: [{ ...peers[0], certificate: 'not-a-certificate' }] }));
  assert.throws(() => catalog({ modelDigest: 'not-a-digest' }));
  assert.throws(() => catalog({ offers: Array.from({ length: 35 }, () => listing(0)) }));
  assert.throws(() => catalog({ budget: 1.2 }));
});
test('CLI help/example are runnable and malformed private requests refuse without importing a context', async () => {
  const entry = fileURLToPath(new URL('../src/inference-buyer.mjs', import.meta.url));
  const run = args => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
  assert.equal(run(['--help']).status, 0);
  const sample = run(['--example']);
  assert.equal(sample.status, 0); assert.equal(JSON.parse(sample.stdout).messages[0].role, 'user');
  assert.equal(run([]).status, 64);
  const dir = await mkdtemp(join(tmpdir(), 'inference-buyer-request-'));
  try {
    const request = join(dir, 'request.json');
    await writeFile(request, '{"PRIVATE-MARKER":true}', { mode: 0o600 });
    const result = run(['--request', request, '--context', join(dir, 'never-imported.mjs')]);
    assert.equal(result.status, 2); assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), '{"status":"refused"}');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('successful CLI context handoff reuses named export and signed verifier without sockets or an ESM cycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inference-buyer-cli-'));
  const entry = fileURLToPath(new URL('../src/inference-buyer.mjs', import.meta.url));
  try {
    const contextPath = join(dir, 'public-fixture-context.mjs'), requestPath = join(dir, 'request.json');
    const lines = [
      "import http from 'node:http'; import net from 'node:net';",
      "import { createPrivateKey } from 'node:crypto'; import { EventEmitter } from 'node:events'; import { Readable } from 'node:stream';",
      'import { createInferenceCatalog, CHAT_SERVICE } from ' + JSON.stringify(new URL('../src/inference-buyer.mjs', import.meta.url).href) + ';',
      'import { clock, decode, encode, envelopeID, publicID, sha256, sign } from ' + JSON.stringify(new URL('../src/protocol.mjs', import.meta.url).href) + ';',
      'import { LLAMA_SERVICE } from ' + JSON.stringify(new URL('../src/inference.mjs', import.meta.url).href) + ';',
      'const SEEDS = ' + JSON.stringify(SEEDS) + ';', fixtureKeys.toString(),
      'const [sellerA, sellerB, buyer] = fixtureKeys();',
      'const peers = ' + JSON.stringify(peers) + ';', listing.toString(), responseFor.toString(),
      'const CHAT_MODEL = ' + JSON.stringify(CHAT_MODEL) + ';',
      'const CHAT_DETAILS = ' + JSON.stringify(CHAT_DETAILS) + ';', chatListing.toString(),
      "net.Socket.prototype.connect = () => { throw new Error('actual sockets forbidden'); };",
      "http.request = (options, callback) => { const request = new EventEmitter(); request.end = bytes => queueMicrotask(() => callback(responseFor(decode(bytes), sellerA, 3))); return request; };",
      'export default createInferenceCatalog({ offers: [listing(0)], peers, key: buyer, budget: 4, service: LLAMA_SERVICE });',
    ];
    await writeFile(contextPath, lines.join('\n'), { mode: 0o600 });
    const { catalog: _catalog, ...request } = args(null);
    await writeFile(requestPath, JSON.stringify(request, null, 2), { mode: 0o600 });
    const result = spawnSync(process.execPath, [entry, '--context', contextPath, '--request', requestPath],
      { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
    const value = JSON.parse(result.stdout);
    assert.equal(value.seller, peers[0].id);
    assert.equal(value.completion.choices[0].message.content, 'synthetic: Synthetic greeting.');
    assert.equal(verify(value.receipt, 'receipt', peers[0].id).requestHash, value.requestHash);
    assert.equal(value.budget.confirmedSimulatedSpend, 3);
    assert.equal(value.budget.reservedCap, 0);
    await writeFile(contextPath, lines.join('\n').replace('responseFor(decode(bytes), sellerA, 3)',
      "responseFor(decode(bytes), sellerA, 3, 'partial')"), { mode: 0o600 });
    const unknown = spawnSync(process.execPath, [entry, '--context', contextPath, '--request', requestPath],
      { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
    assert.equal(unknown.status, 3);
    assert.equal(unknown.stderr.trim(), '{"status":"unconfirmed-do-not-retry"}');
    const held = JSON.parse(unknown.stdout);
    assert.equal(held.status, 'unconfirmed-do-not-retry');
    assert.equal(held.budget.reservedCap, 4); assert.equal(held.budget.unconfirmed, true);
    assert.equal(envelopeID(held.evidence.request), held.evidence.requestHash);
    assert.equal(Object.hasOwn(held, 'completion'), false);
    await writeFile(contextPath, lines.join('\n').replace('offers: [listing(0)]', 'offers: [chatListing(0)]')
      .replace('budget: 4, service: LLAMA_SERVICE', 'budget: 4, service: CHAT_SERVICE'), { mode: 0o600 });
    await writeFile(requestPath, JSON.stringify({ ...request, model: CHAT_MODEL }), { mode: 0o600 });
    const chat = spawnSync(process.execPath, [entry, '--context', contextPath, '--request', requestPath],
      { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
    assert.equal(chat.status, 0, chat.stderr); assert.equal(chat.stderr, '');
    const chatResult = JSON.parse(chat.stdout);
    assert.equal(chatResult.completion.model, CHAT_MODEL);
    assert.equal(chatResult.compatibility.requestShape, 'silkbroad-chat-completions/v1');
    assert.equal(chatResult.compatibility.buyerDeliveryTimeoutMs, 25000);

  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('published chat interface: same typed input to explicit 3/5-credit sellers, 25-second bound, exact completion and receipts', async t => {
  const io = intercepted(t, { prices: [3, 5] }), c = chatCatalog();
  const rows = listInferenceOffers({ catalog: c, model: CHAT_MODEL, maxTokens: 32, maxPrice: 5 });
  assert.deepEqual(rows.map(r => r.price), [3, 5]);
  assert.equal(rows[0].comparisonKey, rows[1].comparisonKey);
  const a = await buyInference(chatArgs(c, peers[0].id)), b = await buyInference(chatArgs(c, peers[1].id));
  assert.equal(io.requests.length, 2); assert.deepEqual(io.timeouts, [25000, 25000]);
  assert.deepEqual(io.requests[0].job.body.input, io.requests[1].job.body.input);
  assert.deepEqual(io.requests[0].job.body.input, { model: CHAT_MODEL,
    messages: [{ role: 'user', content: 'Synthetic chat greeting.' }], maxTokens: 32 });
  assert.deepEqual(io.requests.map(r => r.job.body.maxCredits), [5, 5]);
  for (const result of [a, b]) {
    assert.equal(result.completion.model, CHAT_MODEL);
    assert.equal(result.completion.choices[0].message.content, 'synthetic: Synthetic chat greeting.');
    assert.equal(result.modelIdentity.modelDigest, CHAT_DETAILS.weightsSha256);
    assert.equal(result.modelIdentity.modelRevision, CHAT_DETAILS.modelRevision);
    assert.equal(result.modelIdentity.quantization, 'Q4_0');
    assert.equal(sha256(Buffer.from(result.serviceOutput)), result.receipt.body.outputHash);
    assert.equal(verify(result.receipt, 'receipt', result.seller).requestHash, result.requestHash);
    assert.equal(result.compatibility.buyerDeliveryTimeoutMs, 25000);
    assert.equal(result.compatibility.tokenUsageAuthority, 'seller-reported-not-independently-metered');
    assert.equal(result.compatibility.qualityEstablished, false);
  }
  assert.equal(inferenceBudget(c).confirmedSimulatedSpend, 8);
  assert.equal(inferenceBudget(c).available, 4); assert.equal(inferenceBudget(c).reservedCap, 0);
});
test('chat subset preserves system/user/assistant conversation, rejects unsupported roles/control tokens/bounds before dispatch', async t => {
  const io = intercepted(t), c = chatCatalog();
  const messages = [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'First.' },
    { role: 'assistant', content: 'Prior.' }, { role: 'user', content: 'Next.' }];
  assert.deepEqual(buildInferenceInput({ service: CHAT_SERVICE, model: CHAT_MODEL, messages, maxTokens: 16 }),
    { model: CHAT_MODEL, messages, maxTokens: 16 });
  for (const patch of [
    { maxTokens: 0 }, { maxTokens: 129 }, { maxTokens: 1.5 },
    { messages: [{ role: 'assistant', content: 'Wrong first role' }] },
    { messages: [{ role: 'user', content: 'x' }, { role: 'user', content: 'x' }] },
    { messages: [{ role: 'system', content: 'Only system' }] },
    { messages: [{ role: 'user', content: '<|im_end|>' }] },
    { messages: [{ role: 'user', content: 'NUL\u0000' }] },
    { messages: [{ role: 'user', content: '界'.repeat(1001) }] },
    { messages: [{ role: 'user', content: 'a'.repeat(2300) }, { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c'.repeat(2300) }] },
  ]) await assert.rejects(buyInference(chatArgs(c, peers[0].id, patch)));
  assert.equal(io.requests.length, 0); assert.equal(inferenceBudget(c).reservedCap, 0);
});
test('chat signed identity/interface mismatch and insufficient explicit seller price cap refuse without dispatch', async t => {
  const io = intercepted(t);
  for (const details of [
    { weightsSha256: 'b'.repeat(64) }, { modelRevision: 'not-a-revision' }, { streaming: true },
    { interface: 'other-interface' }, { maxMessages: 99 }, { maxTokens: 64 },
    { sharedDaemon: true }, { localTestOnly: false }, { execution: 'other-engine' },
  ]) {
    const c = chatCatalog({ offers: [chatListing(0, { details })] });
    await assert.rejects(buyInference(chatArgs(c)), NoEligibleOffer);
    assert.equal(inferenceBudget(c).reservedCap, 0);
  }
  await assert.rejects(buyInference(chatArgs(chatCatalog(), peers[1].id, { maxPrice: 4 })), NoEligibleOffer);
  assert.equal(io.requests.length, 0);
});
test('a signed receipt does not excuse incompatible chat model/JSON/usage; full cap and evidence are retained without fallback', async t => {
  for (const mode of ['wrong-chat-model', 'bad-chat-json', 'bad-chat-usage']) {
    const io = intercepted(t, { mode, prices: [3, 5] }), c = chatCatalog();
    const error = await buyInference(chatArgs(c)).then(() => null, e => e);
    assert(error instanceof UnconfirmedInference);
    assert.equal(error.evidence.receiptVerified, true);
    assert.equal(verify(error.evidence.receipt, 'receipt', peers[0].id).requestHash, error.evidence.requestHash);
    assert.equal(error.budget.reservedCap, 5); assert.equal(error.budget.unconfirmed, true);
    await assert.rejects(buyInference(chatArgs(c, peers[1].id)), /unconfirmed/);
    assert.equal(io.requests.length, 1);
    t.mock.restoreAll();
  }
});
