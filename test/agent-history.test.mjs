import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { AgentHistory, HistoryBlocked, MAX_HISTORY_ATTEMPTS } from '../src/agent-history.mjs';
import { runBatch } from '../src/agent.mjs';
import { checkJob, clock, encode, envelopeID, loadKey, publicID, sha256, sign } from '../src/protocol.mjs';
import { CATALOG, JOBS, readJSON, sendJSON } from '../src/transport.mjs';
import { cli, eventually, stopNodes, withNodes } from '../support/local-demo.mjs';

const moduleURL = new URL('../src/agent-history.mjs', import.meta.url).href;
const protocolURL = new URL('../src/protocol.mjs', import.meta.url).href;
const workerSource = `
  import { readFileSync } from 'node:fs';
  import { AgentHistory, HistoryBlocked } from ${JSON.stringify(moduleURL)};
  import { loadKey } from ${JSON.stringify(protocolURL)};
  const config = JSON.parse(readFileSync(0, 'utf8'));
  const history = new AgentHistory(config.file);
  try {
    if (config.intent === 'summary') {
      console.log(JSON.stringify(history.summary()));
    } else {
      try {
        await history.buy({ ...config.options, key: loadKey(config.options.key),
          onChunk: () => console.log('CHUNK') });
        console.log(JSON.stringify({ blocked: false, summary: history.summary() }));
      } catch (error) {
        console.log(JSON.stringify({ blocked: error instanceof HistoryBlocked, summary: history.summary() }));
        process.exitCode = 1;
      }
    }
  } finally { history.close(); }
`;

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-agent-history-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  return { dir, file: join(dir, 'audit.sqlite'), children };
}

function worker(w, config) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', workerSource],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  w.children.push(child);
  const lines = [];
  let stderr = '';
  createInterface({ input: child.stdout }).on('line', line => lines.push(line));
  child.stderr.on('data', bytes => { stderr += bytes; });
  const done = once(child, 'close').then(([code, signal]) => ({ code, signal, lines, stderr }));
  void done.catch(() => {});
  child.stdin.end(JSON.stringify(config));
  return { child, lines, done };
}

async function freshSummary(w) {
  const result = await worker(w, { file: w.file, intent: 'summary' }).done;
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.lines.at(-1));
}

async function fixture(t, price = 3) {
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const id = publicID(sellerKey);
  const state = { mode: 'complete', jobs: 0, reads: 0, receipts: 0 };
  let offer;
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === CATALOG) { state.reads++; sendJSON(res, 200, [offer]); return; }
      assert.equal(req.method, 'POST');
      assert.equal(req.url, JOBS);
      const job = await readJSON(req);
      const body = checkJob(job, id);
      assert.equal(job.publicKey, publicID(buyerKey));
      assert.equal(body.offerId, envelopeID(offer));
      assert.ok(body.maxCredits >= price);
      state.jobs++;
      const text = 'mock: ' + body.input.prompt, requestHash = envelopeID(job);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(encode(sign('chunk', { requestHash, seq: 0, text }, sellerKey)).toString() + '\n');
      if (state.mode === 'hold') return;
      if (state.mode === 'partial') { res.end(); return; }
      state.receipts++;
      res.end(encode(sign('receipt', {
        requestHash, seq: 1, outputHash: sha256(Buffer.from(text)), simulatedCharged: price,
        settlement: 'local-simulation-only',
      }, sellerKey)).toString() + '\n');
    })().catch(error => res.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  const origin = 'http://127.0.0.1:' + server.address().port, now = clock();
  offer = sign('listing', {
    origin, side: 'offer', service: 'inference/mock-v1', issuedAt: now, expiresAt: now + 180,
    terms: { unit: 'simulated-credit/job', price }, details: { model: 'mock-echo', execution: 'mock' },
  }, sellerKey);
  return Object.assign(state, {
    buyerKey, options: { node: origin, peers: [{ id, origin }], key: buyerKey, cap: price, prompt: 'private fixture prompt' },
  });
}

test('an unattended batch has a bounded receipt-only summary after a fresh process restarts', async t => {
  const w = await workspace(t);
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'real seller');
    const history = new AgentHistory(w.file, { create: true });
    const receipts = [];
    const prompts = ['private history prompt alpha', 'private history prompt beta'];
    const batch = await runBatch({
      prompts, budget: 6, jobCap: 3, node: n.buyerOrigin,
      peers: [{ id: n.sellerID, origin: n.sellerOrigin }], key: loadKey(n.buyerKey),
      onEvent: event => { if (event.type === 'receipt') receipts.push(event.envelope); },
    }, options => history.buy(options));
    assert.equal(batch.status, 'completed');
    assert.equal(batch.confirmedSimulatedSpend, 6);
    const summary = history.summary();
    assert.deepEqual(summary, {
      mode: 'local-simulation-only', status: 'idle', attempts: 2, completed: 2,
      confirmedSimulatedSpend: 6, uncertainJobs: 0, uncertainCap: 0, receiptDigests: receipts.map(envelopeID),
    });
    history.close();
    assert.deepEqual(await freshSummary(w), summary);
    const bytes = await readFile(w.file);
    for (const secret of [...prompts, ...prompts.map(p => 'mock: ' + p), await readFile(n.buyerKey, 'utf8'),
      n.buyerID, n.sellerID, receipts[0].body.requestHash, receipts[0].body.outputHash, receipts[0].signature]) {
      assert.equal(bytes.includes(Buffer.from(secret)), false);
    }
    assert.equal((await stat(w.file)).mode & 0o777, 0o600);
  });
});

test('SIGKILL after a verified chunk leaves unknown completion across readers and repeated restart attempts', { timeout: 15000 }, async t => {
  const w = await workspace(t), f = await fixture(t);
  f.mode = 'hold';
  new AgentHistory(w.file, { create: true }).close();
  const keyPath = join(w.dir, 'fixture-buyer.key');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(keyPath, f.buyerKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const config = { file: w.file, options: { ...f.options, key: keyPath } };
  const active = worker(w, config);
  await eventually(() => {
    assert.equal(active.child.exitCode, null);
    return active.lines.includes('CHUNK');
  }, 'unattended buyer partial stream', 160);
  const observer = new AgentHistory(w.file);
  await assert.rejects(observer.buy(f.options), HistoryBlocked);
  observer.close();
  assert.equal(f.jobs, 1);
  active.child.kill('SIGKILL');
  assert.equal((await active.done).signal, 'SIGKILL');
  const summary = await freshSummary(w);
  assert.deepEqual(summary, {
    mode: 'local-simulation-only', status: 'unknown-completion', attempts: 1, completed: 0,
    confirmedSimulatedSpend: 0, uncertainJobs: 1, uncertainCap: 3, receiptDigests: [],
  });
  for (let i = 0; i < 2; i++) {
    const result = await worker(w, config).done;
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.lines.at(-1)), { blocked: true, summary });
  }
  assert.deepEqual(await freshSummary(w), summary);
  assert.equal(f.jobs, 1);
  assert.equal(f.reads, 1);
  assert.equal(f.receipts, 0);
});

test('a failed zero-cap stream remains unknown and cannot be retried after reopening', async t => {
  const w = await workspace(t), f = await fixture(t, 0);
  f.mode = 'partial';
  const history = new AgentHistory(w.file, { create: true });
  await assert.rejects(history.buy(f.options), /without a receipt/);
  assert.equal(history.summary().status, 'unknown-completion');
  assert.equal(history.summary().uncertainCap, 0);
  assert.equal(history.summary().uncertainJobs, 1);
  history.close();
  const reopened = new AgentHistory(w.file);
  await assert.rejects(reopened.buy(f.options), HistoryBlocked);
  assert.equal(reopened.summary().completed, 0);
  reopened.close();
  assert.equal(f.jobs, 1);
});

test('a completed server response with an unavailable audit writer stays unknown instead of being resubmitted', async t => {
  const w = await workspace(t), f = await fixture(t);
  const history = new AgentHistory(w.file, { create: true });
  await assert.rejects(history.buy({ ...f.options, onChunk: () => history.close() }), /database is not open/);
  assert.equal(f.receipts, 1);
  const reopened = new AgentHistory(w.file);
  assert.equal(reopened.summary().status, 'unknown-completion');
  assert.equal(reopened.summary().confirmedSimulatedSpend, 0);
  await assert.rejects(reopened.buy(f.options), HistoryBlocked);
  reopened.close();
  assert.equal(f.jobs, 1);
});

test('missing, existing-create and corrupt histories fail instead of silently resetting counters', async t => {
  const w = await workspace(t);
  assert.throws(() => new AgentHistory(w.file), { code: 'ENOENT' });
  new AgentHistory(w.file, { create: true }).close();
  assert.throws(() => new AgentHistory(w.file, { create: true }), { code: 'EEXIST' });
  const db = new DatabaseSync(w.file);
  db.prepare('UPDATE agent_audit SET state = ? WHERE id = 1').run('{');
  db.close();
  assert.throws(() => new AgentHistory(w.file), SyntaxError);
  assert.throws(() => new AgentHistory(w.file, { create: true }), { code: 'EEXIST' });
});

test('history capacity stops before submission and keeps storage bounded', { timeout: 15000 }, async t => {
  const w = await workspace(t), f = await fixture(t, 0);
  const history = new AgentHistory(w.file, { create: true });
  for (let i = 0; i < MAX_HISTORY_ATTEMPTS; i++) await history.buy(f.options);
  assert.equal(history.summary().status, 'history-full');
  assert.equal(history.summary().attempts, MAX_HISTORY_ATTEMPTS);
  assert.equal(history.summary().receiptDigests.length, MAX_HISTORY_ATTEMPTS);
  await assert.rejects(history.buy(f.options), /history is full/);
  history.close();
  assert.equal(f.jobs, MAX_HISTORY_ATTEMPTS);
  assert.equal(f.reads, MAX_HISTORY_ATTEMPTS);
  assert.ok((await stat(w.file)).size <= 64 * 1024);
});
