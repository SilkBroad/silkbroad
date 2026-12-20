import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, createHash, X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connect } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { startNode } from '../../src/node.mjs';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createChatAdapter, validateChat, frameMessages, wrapCompletion, LIMITS, SERVICE } from './adapter.mjs';
import { startChatSeller, verifyCachedAssets } from './seller.mjs';
import { publicID, verify, envelopeID, sha256 } from '../../src/protocol.mjs';
import { makeJob, verifyJobResponse } from '../../src/buyer.mjs';
import { exchange, getJSON, readJSON, sendJSON, LISTINGS, CATALOG } from '../../src/transport.mjs';
const hash = b => createHash('sha256').update(b).digest('hex');
const model = { id: 'synthetic-offline-chat', revision: '1'.repeat(40), weightsSha256: '2'.repeat(64), quantization: 'Q4_0', template: 'chatml' };
const input = { model: model.id, messages: [{ role: 'user', content: 'Synthetic offline input.' }], maxTokens: 24 };
const native = { model: model.id, content: 'Synthetic offline reply.', truncated: false, tokens_evaluated: 8, tokens_predicted: 3, stop_type: 'eos' };
const collect = async stream => { let x = ''; for await (const s of stream) x += s; return JSON.parse(x); };
async function http(handler) { const server = createServer(handler); server.listen(0, '127.0.0.1'); await once(server, 'listening'); return { server, port: server.address().port, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); } }; }
async function fixture(t, mode = 'normal') {
  const dir = await mkdtemp(join(tmpdir(), 'seller-chat-offline-')); t.after(() => rm(dir, { recursive: true, force: true })); const runtime = join(dir, 'runtime'); await mkdir(runtime);
  const code = `#!${process.execPath}\nimport http from 'node:http';\nconst args=process.argv.slice(2),port=Number(args[args.indexOf('--port')+1]),model=args[args.indexOf('--alias')+1];\n${mode === 'exit' ? 'process.exit(7);' : ''}\nlet calls=0;const server=http.createServer(async(req,res)=>{\nlet body='';for await(const b of req)body+=b;res.setHeader('content-type','application/json');\nif(req.url==='/health')return res.end('{"status":"ok"}');\nif(req.url==='/inspect')return res.end(JSON.stringify({calls,args,envKeys:Object.keys(process.env)}));\nif(req.url!=='/completion'){res.statusCode=404;return res.end('{}');}\ncalls++;const x=JSON.parse(body);${mode === 'hold' ? 'res.writeHead(200);res.flushHeaders();return;' : ''}res.end(JSON.stringify({model,content:'Synthetic offline reply.',truncated:false,tokens_evaluated:8,tokens_predicted:Math.min(3,x.n_predict),stop_type:'eos'}));\n});server.listen(port,'127.0.0.1');process.on('SIGTERM',()=>{server.closeAllConnections();server.close(()=>process.exit(0));});\n`;
  await writeFile(join(runtime, 'daemon.mjs'), code, { mode: 0o700 }); await writeFile(join(runtime, 'library.dat'), 'synthetic runtime data'); await symlink('library.dat', join(runtime, 'library.link'));
  const files = { 'daemon.mjs': { type: 'file', sha256: hash(code) }, 'library.dat': { type: 'file', sha256: hash('synthetic runtime data') }, 'library.link': { type: 'symlink', target: 'library.dat' } };
  const manifestPath = join(dir, 'runtime-pins.json'); const bytes = JSON.stringify(files); await writeFile(manifestPath, bytes);
  const weightsPath = join(dir, 'synthetic.gguf'); const weights = 'Synthetic test bytes, not an actual GGUF or model.'; await writeFile(weightsPath, weights);
  return { dir, files, runtime: { directory: runtime, binary: 'daemon.mjs', manifestPath, manifestSha256: hash(bytes), build: 'synthetic-offline-fixture' }, model: { ...model, weightsPath, weightsSha256: hash(weights) } };
}
async function buyer(t) { const key = generateKeyPairSync('ed25519').privateKey, s = await http((req, res) => sendJSON(res, 200, [])); t.after(s.close); return { key, peer: { id: publicID(key), origin: 'http://127.0.0.1:' + s.port } }; }
async function inspect(seller) { const r = await exchange('http://127.0.0.1:' + seller.daemonPort, '/inspect'); let body = ''; for await (const b of r) body += b; return JSON.parse(body); }

test('chat contract preserves common input/output and refuses role/control/model/token and byte violations', () => {
  validateChat(input, model.id); assert.equal(frameMessages(input.messages), '<|im_start|>user\nSynthetic offline input.<|im_end|>\n<|im_start|>assistant\n');
  validateChat({ ...input, messages: [{ role: 'system', content: 'Be brief.' }, ...input.messages] }, model.id);
  for (const x of [{ ...input, model: 'other' }, { ...input, stream: false }, { ...input, maxTokens: 129 }, { ...input, maxTokens: 0 }, { ...input, messages: [] }, { ...input, messages: [{ role: 'tool', content: 'x' }] }, { ...input, messages: [{ role: 'user', content: '<|im_start|>' }] }, { ...input, messages: [{ role: 'user', content: '\0' }] }, { ...input, messages: [{ role: 'user', content: 'x'.repeat(3001) }] }, { ...input, messages: [{ role: 'user', content: '"'.repeat(2000) }, { role: 'assistant', content: '"'.repeat(2000) }, { role: 'user', content: 'hi' }] }]) assert.throws(() => validateChat(x, model.id));
  assert.equal(wrapCompletion(native, model.id, 24).usage.total_tokens, 11); assert.equal(wrapCompletion({ ...native, stop_type: 'limit', tokens_predicted: 24 }, model.id, 24).choices[0].finish_reason, 'length');
  assert.equal(wrapCompletion({ ...native, content: '', tokens_predicted: 0 }, model.id, 24).choices[0].message.content, '');
  for (const x of [{ ...native, model: 'other' }, { ...native, truncated: true }, { ...native, tokens_predicted: 25 }, { ...native, tokens_evaluated: undefined }, { ...native, stop_type: 'unknown' }]) assert.throws(() => wrapCompletion(x, model.id, 24));
  assert.equal(LIMITS.buyerTimeoutMs, 25_000);
});
test('adapter capacity blocks a second native dispatch and observer errors cannot leak its lock', async t => {
  let calls = 0, entered, release; const firstEntered = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  const s = await http(async (req, res) => { calls++; for await (const _ of req) {} entered(); if (calls === 1) await gate; res.end(JSON.stringify(native)); }); t.after(s.close);
  const adapter = createChatAdapter({ model, port: s.port, onEvent: () => { throw new Error('synthetic observer failure'); } });
  const first = collect(adapter.stream(input, new AbortController().signal)); await firstEntered;
  assert.throws(() => adapter.validate(input), /seller_capacity_busy/); await assert.rejects(collect(adapter.stream(input)), /seller_capacity_busy/); assert.equal(calls, 1);
  release(); await first; await collect(adapter.stream(input)); assert.equal(calls, 2); assert.equal(adapter.details.sharedDaemon, true);
});
test('native failure is not retried and releases capacity for a later distinct job', async t => {
  let calls = 0; const events = []; const s = await http(async (req, res) => { for await (const _ of req) {} calls++; res.end(calls === 1 ? '{' : JSON.stringify(native)); }); t.after(s.close);
  const adapter = createChatAdapter({ model, port: s.port, onEvent: e => events.push(e) });
  await assert.rejects(collect(adapter.stream(input))); assert.equal(calls, 1); await collect(adapter.stream(input)); assert.equal(calls, 2);
  assert.equal(events.filter(x => x.type === 'native_failed_no_retry').length, 1); assert.ok(!JSON.stringify(events).includes(input.messages[0].content));
});
test('caller cancellation aborts native delivery without retry and releases capacity', async t => {
  let calls = 0, entered; const firstEntered = new Promise(r => { entered = r; });
  const s = await http(async (req, res) => { for await (const _ of req) {} calls++; if (calls === 1) { entered(); return; } res.end(JSON.stringify(native)); }); t.after(s.close);
  const adapter = createChatAdapter({ model, port: s.port }), abort = new AbortController();
  const pending = collect(adapter.stream(input, abort.signal)); await firstEntered; abort.abort(); await assert.rejects(pending); assert.equal(calls, 1);
  await collect(adapter.stream(input)); assert.equal(calls, 2);
});
test('cached model/runtime verification checks exact files, library links and explicit pins without execution', async t => {
  const f = await fixture(t); const pins = await verifyCachedAssets(f); assert.equal(pins.model.weightsSha256, f.model.weightsSha256); assert.equal(pins.runtimeManifestSha256, f.runtime.manifestSha256);
  await assert.rejects(verifyCachedAssets({ ...f, model: { ...f.model, weightsSha256: '0'.repeat(64) } }), /weights_pin_mismatch/);
  await assert.rejects(verifyCachedAssets({ ...f, runtime: { ...f.runtime, manifestSha256: '0'.repeat(64) } }), /runtime_manifest_pin_mismatch/);
  await writeFile(join(f.runtime.directory, 'unexpected'), 'not pinned'); await assert.rejects(verifyCachedAssets(f), /runtime_file_set_mismatch/);
});
test('runtime traversal and external symlink targets are refused', async t => {
  const f = await fixture(t); await assert.rejects(verifyCachedAssets({ ...f, runtime: { ...f.runtime, binary: '../daemon' } }), /unsafe_runtime_path/);
  await rm(join(f.runtime.directory, 'library.link')); await symlink('../synthetic.gguf', join(f.runtime.directory, 'library.link'));
  f.files['library.link'].target = '../synthetic.gguf'; const bytes = JSON.stringify(f.files); await writeFile(f.runtime.manifestPath, bytes); f.runtime.manifestSha256 = hash(bytes);
  await assert.rejects(verifyCachedAssets(f), /runtime_symlink_escape/);
});
test('seller rejects non-loopback, HTTPS-without-pins, unlimited lifetime and wrong assets before child startup', async t => {
  const f = await fixture(t), b = await buyer(t), events = []; const base = { ...f, buyerPeer: b.peer, simulatedPrice: 3, onEvent: e => events.push(e) }; delete base.dir; delete base.files;
  for (const change of [{ listen: '0.0.0.0:0' }, { buyerPeer: { ...b.peer, origin: 'http://example.test:80' } }, { buyerPeer: { ...b.peer, origin: 'https://127.0.0.1:1' } }, { lifetimeMs: Infinity }, { lifetimeMs: 600001 }, { simulatedPrice: -1 }, { extraArgs: ['--host', '0.0.0.0'] }, { model: { ...f.model, weightsSha256: '0'.repeat(64) } }]) await assert.rejects(startChatSeller({ ...base, ...change }));
  assert.deepEqual(events, []);
});
test('one reusable setup verifies signed delivery through existing core and closes its owned fake daemon', async t => {
  const f = await fixture(t), b = await buyer(t), events = []; process.env.SELLER_CHAT_TEST_SENTINEL = 'must-not-be-forwarded'; t.after(() => { delete process.env.SELLER_CHAT_TEST_SENTINEL; });
  const seller = await startChatSeller({ runtime: f.runtime, model: f.model, buyerPeer: b.peer, simulatedPrice: 5, lifetimeMs: 10_000, onEvent: e => events.push(e) }); t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin }; assert.notEqual(seller.id, b.peer.id); assert.match(seller.origin, /^http:\/\/127\.0\.0\.1:/);
  const offers = await getJSON(peer.origin, LISTINGS); const offer = offers[0]; assert.equal(offers.length, 1); assert.equal(offer.body.service, SERVICE); assert.equal(offer.body.details.sharedDaemon, false); assert.equal(offer.body.details.runtimeManifestSha256, f.runtime.manifestSha256);
  const job = makeJob(offer, b.key, 5, { ...input, model: f.model.id }), chunks = [];
  const response = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: job, timeout: LIMITS.buyerTimeoutMs }); const delivery = await verifyJobResponse(response, peer, offer, job, c => chunks.push(c));
  const receipt = verify(delivery.receipt, 'receipt', peer.id); assert.equal(receipt.requestHash, envelopeID(job)); assert.equal(receipt.simulatedCharged, 5); assert.equal(receipt.outputHash, sha256(Buffer.from(delivery.output))); assert.equal(receipt.settlement, 'local-simulation-only'); assert.equal(JSON.parse(delivery.output).choices[0].message.content, native.content);
  const badJob = makeJob(offer, b.key, 5, { ...input, model: 'other' }); const rejected = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: badJob }); assert.equal(rejected.statusCode, 400); await readJSON(rejected);
  const info = await inspect(seller); assert.equal(info.calls, 1); assert.ok(!info.envKeys.includes('SELLER_CHAT_TEST_SENTINEL')); assert.ok(!info.envKeys.includes('HTTP_PROXY')); assert.ok(!info.envKeys.includes('NODE_OPTIONS')); assert.equal(info.args[info.args.indexOf('--host') + 1], '127.0.0.1'); assert.ok(info.args.includes('--offline')); assert.ok(info.args.includes('--no-context-shift'));
  const stopped = await seller.stop(); assert.equal(stopped.daemonExitCode, 0); assert.equal(stopped.sellerStopped, true); assert.equal(await seller.stop(), stopped); assert.equal(await seller.closed, stopped);
  await assert.rejects(exchange('http://127.0.0.1:' + seller.daemonPort, '/health', { timeout: 300 })); assert.ok(!JSON.stringify(events).includes(input.messages[0].content));
});
test('finite lifetime automatically closes seller and fake daemon', async t => {
  const f = await fixture(t), b = await buyer(t); const seller = await startChatSeller({ runtime: f.runtime, model: f.model, buyerPeer: b.peer, simulatedPrice: 3, lifetimeMs: 1000 });
  const done = await seller.closed; assert.equal(done.reason, 'lifetime-expired'); assert.equal(done.daemonExitCode, 0); assert.equal(done.sellerStopped, true);
});
test('failed fake daemon startup leaves no running owned service', async t => {
  const f = await fixture(t, 'exit'), b = await buyer(t), events = [];
  await assert.rejects(startChatSeller({ runtime: f.runtime, model: f.model, buyerPeer: b.peer, simulatedPrice: 3, startupTimeoutMs: 1000, onEvent: e => events.push(e) }), /daemon_startup/);
  const stopped = events.find(e => e.type === 'seller_stopped'); assert.equal(stopped.daemonExitCode, 7); assert.equal(stopped.sellerStopped, true); assert.ok(!events.some(e => e.type === 'seller_ready'));
});

// Certificates and transport keys are generated only in private temporary test directories.
async function tlsMaterial(t, name, san = 'IP:127.0.0.1') {
  const dir = await mkdtemp(join(tmpdir(), 'seller-chat-tls-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, name + '.pem'), key = join(dir, name + '.key');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1', '-subj', '/CN=SilkBroad isolated offline test', '-addext', 'subjectAltName=' + san, '-keyout', key, '-out', cert]);
  return { cert: await readFile(cert), key: await readFile(key) };
}
async function tlsBuyer(t) {
  const tls = await tlsMaterial(t, 'buyer'), key = generateKeyPairSync('ed25519').privateKey;
  const node = await startNode({ key, listen: '127.0.0.1:0', peers: [], demand: 'Synthetic TLS test bid', bidMax: 5, bidTarget: { service: SERVICE, model: model.id }, tls }); t.after(() => node.stop());
  return { key, tls, node, peer: { id: node.id, origin: node.origin, certificate: tls.cert } };
}
async function eventually(check) { for (let i = 0; i < 60; i++) { if (await check()) return; await sleep(20); } assert.fail('bounded local observation timed out'); }

test('opt-in TLS pins discovery and signed delivery to the actual HTTPS origin, refusing wrong pins and downgrade', async t => {
  const f = await fixture(t), b = await tlsBuyer(t), tls = await tlsMaterial(t, 'seller'), wrong = await tlsMaterial(t, 'unrelated');
  const supplied = { cert: Buffer.from(tls.cert), key: Buffer.from(tls.key) }, buyerPin = Buffer.from(b.peer.certificate);
  const pending = startChatSeller({ runtime: f.runtime, model: f.model, buyerPeer: { ...b.peer, certificate: buyerPin }, tls: supplied, simulatedPrice: 3, lifetimeMs: 10_000 });
  // Validation snapshots caller buffers before asynchronous cache verification/startup.
  supplied.cert.fill(0); supplied.key.fill(0); buyerPin.fill(0);
  const seller = await pending; t.after(() => seller.stop()); const peer = { id: seller.id, origin: seller.origin, certificate: tls.cert };
  assert.match(seller.origin, /^https:\/\/127\.0\.0\.1:/); assert.equal(seller.tlsCertificateSha256, hash(new X509Certificate(tls.cert).raw));
  const [offer] = await getJSON(peer.origin, LISTINGS, undefined, undefined, peer.certificate); assert.equal(offer.body.origin, peer.origin); assert.equal(offer.publicKey, seller.id);
  await eventually(async () => (await getJSON(peer.origin, CATALOG, undefined, undefined, peer.certificate)).some(x => x.publicKey === b.peer.id && x.body.origin === b.peer.origin));
  const job = makeJob(offer, b.key, 3, { ...input, model: f.model.id }), chunks = [];
  const response = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: job, certificate: peer.certificate, timeout: LIMITS.buyerTimeoutMs });
  assert.equal(response.socket.getProtocol(), 'TLSv1.3'); assert.equal(hash(response.socket.getPeerCertificate().raw), seller.tlsCertificateSha256);
  const delivery = await verifyJobResponse(response, peer, offer, job, x => chunks.push(x)), receipt = verify(delivery.receipt, 'receipt', seller.id);
  assert.equal(receipt.requestHash, envelopeID(job)); assert.equal(receipt.outputHash, sha256(Buffer.from(delivery.output))); assert.equal(receipt.seq, chunks.length); assert.equal(receipt.simulatedCharged, 3); assert.equal(receipt.settlement, 'local-simulation-only');
  await assert.rejects(getJSON(peer.origin, LISTINGS), /certificate pin|peer certificate/);
  await assert.rejects(exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: makeJob(offer, b.key, 3, input), certificate: wrong.cert }), /certificate|self.signed|verify/i);
  await assert.rejects(getJSON(peer.origin.replace('https:', 'http:'), LISTINGS));
  const low = connect({ host: '127.0.0.1', port: Number(new URL(peer.origin).port), maxVersion: 'TLSv1.2', ca: tls.cert });
  try { await assert.rejects(once(low, 'secureConnect'), /protocol|version/i); } finally { low.destroy(); }
  const replay = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: job, certificate: tls.cert }); assert.equal(replay.statusCode, 409); assert.equal((await readJSON(replay)).error, 'replay');
  const capped = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: makeJob(offer, b.key, 2, input), certificate: tls.cert }); assert.equal(capped.statusCode, 400); assert.equal((await readJSON(capped)).error, 'price_above_cap');
  assert.equal((await inspect(seller)).calls, 1); const stopped = await seller.stop(); assert.equal(stopped.daemonExitCode, 0); assert.equal(stopped.sellerStopped, true);
});

test('TLS configuration rejects missing pins, mixed plaintext profiles, wrong key/SAN and accidental private pin material before startup', async t => {
  const f = await fixture(t), b = await tlsBuyer(t), tls = await tlsMaterial(t, 'seller'), badSAN = await tlsMaterial(t, 'wrong-san', 'DNS:localhost'), events = [];
  const options = { runtime: f.runtime, model: f.model, buyerPeer: b.peer, simulatedPrice: 3, tls, onEvent: x => events.push(x) };
  for (const changed of [
    { tls: undefined }, { tls: { cert: tls.cert } }, { tls: { ...tls, minVersion: 'TLSv1.2' } },
    { buyerPeer: { id: b.peer.id, origin: b.peer.origin } }, { buyerPeer: { ...b.peer, origin: b.peer.origin.replace('https:', 'http:') } },
    { tls: { cert: tls.cert, key: b.tls.key } }, { tls: badSAN }, { buyerPeer: { ...b.peer, certificate: badSAN.cert } },
    { buyerPeer: { ...b.peer, certificate: Buffer.concat([b.tls.cert, b.tls.key]) } }, { tls: { ...tls, key: Buffer.alloc(65537) } },
    { buyerPeer: { ...b.peer, certificate: 'not a certificate' } },
  ]) await assert.rejects(startChatSeller({ ...options, ...changed }));
  const realNow = Date.now;
  try {
    for (const time of [Date.parse(new X509Certificate(tls.cert).validFrom) - 1000, Date.parse(new X509Certificate(tls.cert).validTo) + 1000]) {
      Date.now = () => time; await assert.rejects(startChatSeller(options), /outside_validity/);
    }
  } finally { Date.now = realNow; }
  assert.deepEqual(events, []);
});

test('a valid-looking wrong buyer pin cannot authenticate discovery; pins are not mutual-TLS client credentials', async t => {
  const f = await fixture(t), b = await tlsBuyer(t), tls = await tlsMaterial(t, 'seller'), wrong = await tlsMaterial(t, 'wrong-buyer-pin');
  assert.equal((await getJSON(b.peer.origin, LISTINGS, undefined, undefined, b.tls.cert))[0].publicKey, b.peer.id);
  await assert.rejects(getJSON(b.peer.origin, LISTINGS, undefined, undefined, wrong.cert), /certificate|self.signed|verify/i);
  const seller = await startChatSeller({ runtime: f.runtime, model: f.model, buyerPeer: { ...b.peer, certificate: wrong.cert }, tls, simulatedPrice: 3, lifetimeMs: 10_000 }); t.after(() => seller.stop());
  await sleep(400); assert.deepEqual(await getJSON(seller.origin, CATALOG, undefined, undefined, tls.cert), []); assert.equal((await inspect(seller)).calls, 0);
});

test('cancelled HTTPS job remains unconfirmed and cannot reuse its reserved request identity', async t => {
  const f = await fixture(t, 'hold'), b = await tlsBuyer(t), tls = await tlsMaterial(t, 'seller'), events = [];
  const seller = await startChatSeller({ runtime: f.runtime, model: f.model, buyerPeer: b.peer, tls, simulatedPrice: 3, lifetimeMs: 10_000, onEvent: x => events.push(x) }); t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin, certificate: tls.cert }, [offer] = await getJSON(peer.origin, LISTINGS, undefined, undefined, tls.cert), job = makeJob(offer, b.key, 3, input), abort = new AbortController();
  const response = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: job, certificate: tls.cert, signal: abort.signal, timeout: LIMITS.buyerTimeoutMs });
  const unconfirmed = assert.rejects(verifyJobResponse(response, peer, offer, job)); await eventually(async () => (await inspect(seller)).calls === 1); abort.abort(); await unconfirmed;
  await eventually(async () => events.some(x => x.type === 'native_failed_no_retry')); await sleep(25);
  const replay = await exchange(peer.origin, '/v1/jobs', { method: 'POST', payload: job, certificate: tls.cert }); assert.equal(replay.statusCode, 409); assert.equal((await readJSON(replay)).error, 'replay'); assert.equal((await inspect(seller)).calls, 1);
});
