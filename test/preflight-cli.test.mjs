import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, cliInput, eventually, withNodes } from '../support/local-demo.mjs';
import { checkJob, clock, encode, envelopeID, publicID, sha256, sign, verify } from '../src/protocol.mjs';
import { CATALOG, JOBS, LISTINGS, readBytes, sendJSON } from '../src/transport.mjs';

async function endpoint(t, handle) {
  const server = createServer((req, res) => { void handle(req, res).catch(error => res.destroy(error)); });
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
  return { origin, close };
}

async function seller(t, price) {
  const key = generateKeyPairSync('ed25519').privateKey, id = publicID(key);
  const state = { mode: 'complete', seen: [] };
  let offer;
  const e = await endpoint(t, async (req, res) => {
    const bytes = await readBytes(req, 8192);
    state.seen.push({ method: req.method, path: req.url, bytes: bytes.length });
    if (req.method === 'GET' && req.url === LISTINGS) {
      if (state.mode === 'ambiguous') sendJSON(res, 503, {});
      else sendJSON(res, 200, [offer]);
      return;
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, JOBS);
    const job = JSON.parse(bytes.toString());
    const body = checkJob(job, id);
    state.job = job;
    if (body.offerId !== envelopeID(offer)) {
      sendJSON(res, 404, { error: 'unknown_offer_or_service' });
      return;
    }
    assert.ok(body.maxCredits >= price);
    if (state.mode === 'reset') { res.destroy(); return; }
    if (state.mode === 'reject') { sendJSON(res, 503, { error: 'fixture_refused_job' }); return; }
    const text = 'mock: ' + body.input.prompt, requestHash = envelopeID(job);
    const chunk = sign('chunk', { requestHash, seq: 0, text }, key);
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(encode(chunk).toString() + '\n');
    if (state.mode === 'partial') { res.end(); return; }
    const receipt = sign('receipt', {
      requestHash, seq: 1, outputHash: sha256(Buffer.from(text)), simulatedCharged: price,
      settlement: 'local-simulation-only',
    }, key);
    res.end(encode(receipt).toString() + '\n');
  });
  const refresh = () => {
    const now = clock();
    offer = sign('listing', {
      side: 'offer', service: 'inference/mock-v1', origin: e.origin, issuedAt: now, expiresAt: now + 180,
      terms: { unit: 'simulated-credit/job', price },
      details: { model: 'mock-echo', execution: 'mock', offerNonce: randomBytes(16).toString('hex') },
    }, key);
  };
  refresh();
  Object.assign(state, e, { id, peer: id + '@' + e.origin, refresh });
  return Object.defineProperty(state, 'offer', { get: () => offer });
}

async function catalog(t, rows) {
  return (await endpoint(t, async (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, CATALOG);
    sendJSON(res, 200, rows);
  })).origin;
}

async function buyer(t) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-preflight-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = join(dir, 'buyer.key');
  return { key, id: await cli('keygen', '--out', key) };
}
const paths = s => s.seen.map(row => row.method + ' ' + row.path);
const frames = output => output ? output.trimEnd().split('\n').map(JSON.parse) : [];

test('help describes buy-only opt-in and the no-retry boundary', async () => {
  const help = await cli('--help');
  assert.match(help, /\[--preflight\]/);
  assert.match(help, /buy --preflight opts into read-only checks/);
  assert.match(help, /before dispatch/);
  assert.match(help, /never retries a job or switches sellers/);
  assert.match(help, /unconfirmed without a verified receipt/);
  assert.match(help, /off by default/);
  for (const command of ['digest', 'buy-batch']) {
    await assert.rejects(cli(command, '--preflight'), /Unknown option.*preflight/);
  }
});

test('CLI preflight skips stale and unavailable offers and buys from a pinned CLI peer; omission preserves the default',
  { timeout: 15000 }, async t => {
    await withNodes(async n => {
      const live = await eventually(async () =>
        JSON.parse(await cli('list', '--node', n.buyerOrigin))[0], 'real CLI seller offer');
      const stale = await seller(t, 1), unavailable = await seller(t, 2);
      const old = stale.offer, gone = unavailable.offer;
      stale.refresh();
      await unavailable.close();
      const node = await catalog(t, [old, gone, live]);
      const args = ['buy', '--node', node, '--key', n.buyerKey, '--peer=' + stale.peer,
        '--peer=' + unavailable.peer, '--peer=' + n.sellerPeer, '--prompt-stdin'];
      const prompt = 'CLI preflight loopback 🦙';
      await assert.rejects(cliInput(prompt, ...args, '--cap', '3'), error => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /HTTP 404.*unknown_offer_or_service/);
        assert.equal(error.stdout, '');
        return true;
      });
      assert.deepEqual(paths(stale), ['POST ' + JOBS]);
      assert.equal(stale.job.publicKey, n.buyerID);

      stale.seen.length = 0;
      delete stale.job;
      await assert.rejects(cliInput(prompt, ...args, '--cap', '2', '--preflight'), /no live, trusted mock offer/);
      assert.deepEqual(paths(stale), ['GET ' + LISTINGS]);
      assert.equal(stale.job, undefined);

      stale.seen.length = 0;
      const result = frames(await cliInput(prompt, ...args, '--cap', '3', '--preflight'));
      const receipt = verify(result.pop(), 'receipt', n.sellerID);
      assert.ok(result.length > 1);
      const output = result.map((env, seq) => {
        const body = verify(env, 'chunk', n.sellerID);
        assert.equal(body.seq, seq);
        assert.equal(body.requestHash, receipt.requestHash);
        return body.text;
      }).join('');
      assert.equal(output, 'mock: ' + prompt);
      assert.equal(receipt.seq, result.length);
      assert.equal(receipt.outputHash, sha256(Buffer.from(output)));
      assert.equal(receipt.simulatedCharged, 3);
      assert.equal(receipt.settlement, 'local-simulation-only');
      assert.deepEqual(paths(stale), ['GET ' + LISTINGS]);
      assert.ok(stale.seen.every(row => row.bytes === 0));
      assert.equal(stale.job, undefined);
    });
  });

test('CLI preflight never retries a submitted job or switches sellers after a failed or partial response', async t => {
  const b = await buyer(t);
  for (const mode of ['partial', 'reset', 'reject']) {
    await t.test(mode, async t => {
      const first = await seller(t, 1), fallback = await seller(t, 3);
      first.mode = mode;
      const node = await catalog(t, [first.offer, fallback.offer]);
      await assert.rejects(cli('buy', '--node', node, '--key', b.key, '--peer=' + first.peer,
        '--peer=' + fallback.peer, '--cap', '3', '--prompt', 'synthetic CLI loss', '--preflight'), error => {
        assert.equal(error.code, 1);
        const output = frames(error.stdout);
        assert.ok(output.every(env => env.kind === 'chunk'));
        assert.equal(output.length, mode === 'partial' ? 1 : 0);
        if (mode === 'partial') {
          const body = verify(output[0], 'chunk', first.id);
          assert.equal(body.requestHash, envelopeID(first.job));
          assert.equal(body.seq, 0);
          assert.equal(body.text, 'mock: synthetic CLI loss');
          assert.match(error.stderr, /without a receipt/);
        }
        if (mode === 'reset') assert.match(error.stderr, /socket hang up|aborted/);
        if (mode === 'reject') assert.match(error.stderr, /HTTP 503.*fixture_refused_job/);
        return true;
      });
      assert.deepEqual(paths(first), ['GET ' + LISTINGS, 'POST ' + JOBS]);
      assert.equal(first.job.publicKey, b.id);
      assert.equal(first.job.body.maxCredits, 3);
      assert.deepEqual(paths(fallback), []);
    });
  }
});

test('an ambiguous CLI preflight failure sends no job and does not probe a fallback', async t => {
  const b = await buyer(t), first = await seller(t, 1), fallback = await seller(t, 3);
  first.mode = 'ambiguous';
  const node = await catalog(t, [first.offer, fallback.offer]);
  await assert.rejects(cli('buy', '--node', node, '--key', b.key, '--peer=' + first.peer,
    '--peer=' + fallback.peer, '--cap', '3', '--prompt', 'synthetic CLI probe', '--preflight'), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /unexpected catalog HTTP response/);
    return true;
  });
  assert.deepEqual(paths(first), ['GET ' + LISTINGS]);
  assert.equal(first.job, undefined);
  assert.deepEqual(paths(fallback), []);
});
