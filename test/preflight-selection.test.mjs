import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { buy, NoEligibleOffer, preflightOffer } from '../src/buyer.mjs';
import { checkJob, clock, encode, envelopeID, loadKey, parsePeer, publicID, sha256, sign, verify } from '../src/protocol.mjs';
import { CATALOG, JOBS, LISTINGS, readBytes, sendJSON } from '../src/transport.mjs';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;

async function endpoint(t, handle) {
  const server = createServer((req, res) => {
    void handle(req, res).catch(error => res.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const close = async () => {
    if (!server.listening) return;
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  return { server, origin, close };
}

async function seller(t, { price = 2, service = 'inference/mock-v1', details = { model: 'mock-echo', execution: 'mock' } } = {}) {
  const signingKey = key(), id = publicID(signingKey);
  const seen = [];
  let current;
  const state = { mode: 'complete', seen, afterProbe: () => {} };
  const e = await endpoint(t, async (req, res) => {
    const bytes = await readBytes(req, 8192);
    seen.push({ method: req.method, path: req.url, bytes: bytes.length });
    if (req.method === 'GET' && req.url === LISTINGS) {
      if (state.mode === 'get-reset') { res.destroy(); return; }
      if (state.mode === 'get-timeout') return;
      if (state.mode === 'get-status') { sendJSON(res, 503, {}); return; }
      if (state.mode === 'get-json' || state.mode === 'get-large') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(state.mode === 'get-json' ? '{' : ' '.repeat(16395));
        return;
      }
      let rows = [current];
      if (state.mode === 'get-bad-signature') rows = [{ ...current, signature: 'A'.repeat(86) }];
      if (state.mode === 'get-wrong-origin') rows = [sign('listing', { ...current.body, origin: 'http://127.0.0.1:1' }, signingKey)];
      if (state.mode === 'get-many') rows = [current, current, current];
      sendJSON(res, 200, rows);
      state.afterProbe();
      if (state.mode === 'close-after-probe') e.server.close();
      return;
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, JOBS);
    const job = JSON.parse(bytes.toString());
    const body = checkJob(job, id);
    state.job = job;
    if (body.offerId !== envelopeID(current) || state.mode === 'post-reject') {
      sendJSON(res, 404, { error: 'unknown_offer_or_service' });
      return;
    }
    if (state.mode === 'post-reset') { res.destroy(); return; }
    const text = 'mock: ' + body.input.prompt;
    const requestHash = envelopeID(job);
    const chunk = sign('chunk', { requestHash, seq: 0, text }, signingKey);
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(encode(chunk).toString() + '\n');
    if (state.mode === 'post-partial') { res.end(); return; }
    const receipt = sign('receipt', {
      requestHash, seq: 1, outputHash: sha256(Buffer.from(text)), simulatedCharged: current.body.terms.price,
      settlement: 'local-simulation-only',
    }, signingKey);
    res.end(encode(receipt).toString() + '\n');
  });
  function refresh(nextPrice = price) {
    const now = clock();
    current = sign('listing', {
      side: 'offer', service, origin: e.origin, issuedAt: now, expiresAt: now + 180,
      terms: { unit: 'simulated-credit/job', price: nextPrice },
      details: { ...details, offerNonce: randomBytes(16).toString('hex') },
    }, signingKey);
    return current;
  }
  refresh();
  Object.assign(state, e, { peer: { id, origin: e.origin }, refresh });
  return Object.defineProperty(state, 'offer', { get: () => current });
}

async function catalog(t, rows) {
  const e = await endpoint(t, async (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, CATALOG);
    sendJSON(res, 200, rows);
  });
  return e.origin;
}

function options(node, peers, extra = {}) {
  return { node, peers, key: key(), cap: 3, prompt: 'synthetic preflight', preflight: true, ...extra };
}
const paths = s => s.seen.map(r => r.method + ' ' + r.path);

test('standalone preflight is read-only and distinguishes ready, stale and connect-refused', async t => {
  const s = await seller(t);
  const cached = s.offer;
  assert.equal(await preflightOffer(s.peer, cached), 'ready');
  s.refresh();
  assert.equal(await preflightOffer(s.peer, cached), 'stale');
  await assert.rejects(preflightOffer({ ...s.peer, id: publicID(key()) }, cached), /unexpected signer/);
  await assert.rejects(preflightOffer({ ...s.peer, origin: 'http://127.0.0.1:1' }, cached), /endpoint/);
  assert.deepEqual(paths(s), ['GET ' + LISTINGS, 'GET ' + LISTINGS]);
  assert.ok(s.seen.every(r => r.bytes === 0));
  await s.close();
  assert.equal(await preflightOffer(s.peer, cached), 'unavailable');
  assert.equal(s.job, undefined);
});

test('preflight skips stale and unavailable candidates while retaining pins, service, model, cap and visibility checks', async t => {
  const stale = await seller(t, { price: 1 });
  const old = stale.offer;
  stale.refresh(99); // Never import changed price/terms as a replacement agreement.
  const gone = await seller(t, { price: 2 });
  const goneOffer = gone.offer;
  await gone.close();
  const hidden = await seller(t, { price: 1 });
  const costly = await seller(t, { price: 4 });
  const wrongService = await seller(t, { price: 0, service: 'digest/sha256-v1' });
  const wrongModel = await seller(t, { price: 0, details: { model: 'wrong', execution: 'mock' } });
  const unpinned = await seller(t, { price: 0 });
  const fallback = await seller(t, { price: 3 });
  const peers = [stale, gone, hidden, costly, wrongService, wrongModel, fallback].map(s => s.peer);
  const visible = env => env.publicKey !== hidden.peer.id;
  const node = await catalog(t, [old, goneOffer, hidden.offer, costly.offer, wrongService.offer,
    wrongModel.offer, unpinned.offer, fallback.offer]);
  const result = await buy(options(node, peers, { visible }));
  assert.equal(verify(result.receipt, 'receipt', fallback.peer.id).simulatedCharged, 3);
  assert.equal(fallback.job.body.maxCredits, 3);
  assert.equal(result.output, 'mock: synthetic preflight');
  assert.deepEqual(paths(stale), ['GET ' + LISTINGS]);
  assert.deepEqual(paths(fallback), ['GET ' + LISTINGS, 'POST ' + JOBS]);
  for (const excluded of [hidden, costly, wrongService, wrongModel, unpinned]) assert.deepEqual(paths(excluded), []);
  assert.equal(stale.job, undefined);
  assert.equal(gone.job, undefined);

  const none = await catalog(t, [hidden.offer, costly.offer]);
  await assert.rejects(buy(options(none, peers, { visible })), NoEligibleOffer);
  assert.deepEqual(paths(hidden), []);
  assert.deepEqual(paths(costly), []);
  const noneReady = await catalog(t, [old, goneOffer]);
  // No signing key is needed when every candidate is rejected by preflight.
  await assert.rejects(buy(options(noneReady, peers, { key: null })), NoEligibleOffer);
  assert.equal(stale.job, undefined);
});

test('visibility is checked again after preflight and before signing or dispatching a job', async t => {
  const first = await seller(t, { price: 1 }), fallback = await seller(t, { price: 3 });
  let allowed = true;
  first.afterProbe = () => { allowed = false; };
  const node = await catalog(t, [first.offer, fallback.offer]);
  const result = await buy(options(node, [first.peer, fallback.peer], {
    visible: env => env.publicKey !== first.peer.id || allowed,
  }));
  verify(result.receipt, 'receipt', fallback.peer.id);
  assert.deepEqual(paths(first), ['GET ' + LISTINGS]);
  assert.equal(first.job, undefined);
});

test('default buying still dispatches the first cached offer without preflight or fallback', async t => {
  const first = await seller(t, { price: 1 }), fallback = await seller(t, { price: 3 });
  const old = first.offer;
  first.refresh();
  const node = await catalog(t, [old, fallback.offer]);
  const args = options(node, [first.peer, fallback.peer]);
  delete args.preflight;
  await assert.rejects(buy(args), /HTTP 404.*unknown_offer_or_service/);
  assert.deepEqual(paths(first), ['POST ' + JOBS]);
  assert.deepEqual(paths(fallback), []);
});

test('ambiguous preflight failures stop selection without any job or fallback probe', { timeout: 15000 }, async t => {
  for (const mode of ['get-status', 'get-reset', 'get-bad-signature', 'get-wrong-origin', 'get-many', 'get-json', 'get-large', 'get-timeout']) {
    await t.test(mode, async t => {
      const first = await seller(t, { price: 1 }), fallback = await seller(t, { price: 3 });
      first.mode = mode;
      const node = await catalog(t, [first.offer, fallback.offer]);
      await assert.rejects(buy(options(node, [first.peer, fallback.peer])));
      assert.deepEqual(paths(first), ['GET ' + LISTINGS]);
      assert.deepEqual(paths(fallback), []);
      assert.equal(first.job, undefined);
    });
  }
});

test('no job outcome re-enters selection after dispatch starts, even after a successful preflight', async t => {
  for (const mode of ['post-partial', 'post-reset', 'post-reject', 'close-after-probe']) {
    await t.test(mode, async t => {
      const first = await seller(t, { price: 1 }), fallback = await seller(t, { price: 3 });
      first.mode = mode;
      const node = await catalog(t, [first.offer, fallback.offer]);
      const chunks = [];
      await assert.rejects(buy(options(node, [first.peer, fallback.peer], { onChunk: env => chunks.push(env) })), error => {
        if (mode === 'close-after-probe') assert.equal(error.code, 'ECONNREFUSED');
        if (mode === 'post-reset') assert.equal(error.code, 'ECONNRESET');
        if (mode === 'post-partial') assert.match(error.message, /without a receipt/);
        if (mode === 'post-reject') assert.match(error.message, /HTTP 404.*unknown_offer_or_service/);
        return true;
      });
      assert.deepEqual(paths(fallback), []);
      assert.deepEqual(paths(first), mode === 'close-after-probe'
        ? ['GET ' + LISTINGS] : ['GET ' + LISTINGS, 'POST ' + JOBS]);
      assert.equal(chunks.length, mode === 'post-partial' ? 1 : 0);
      if (chunks.length) {
        const body = verify(chunks[0], 'chunk', first.peer.id);
        assert.equal(body.requestHash, envelopeID(first.job));
        assert.equal(body.seq, 0);
      }
    });
  }
});

test('module preflight selects and verifies a real loopback CLI seller after detecting a stale cached offer', async t => {
  await withNodes(async n => {
    const real = await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin))[0], 'CLI seller offer');
    const stale = await seller(t, { price: 1 });
    const old = stale.offer;
    stale.refresh();
    const node = await catalog(t, [old, real]);
    const result = await buy(options(node, [stale.peer, parsePeer(n.sellerPeer)], { key: loadKey(n.buyerKey) }));
    assert.equal(result.output, 'mock: synthetic preflight');
    assert.equal(verify(result.receipt, 'receipt', n.sellerID).simulatedCharged, 3);
    assert.deepEqual(paths(stale), ['GET ' + LISTINGS]);
  });
});
