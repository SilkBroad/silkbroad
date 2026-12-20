// One bounded localhost fixture: eight intended submissions, no repeat cohorts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { sha256, verify } from '../src/protocol.mjs';

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const capacity = 4, cap = 4;
const longPrompt = label => label.padEnd(512, 'x');

async function main() {
  assert.equal(process.argv.length, 2, 'usage: node scripts/peer-capacity-smoke.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-capacity-'));
  const nodes = [], purchases = [];
  try {
    const binds = await ports(7);
    const roles = await Promise.all(binds.map(async (bind, i) => {
      const key = join(dir, 'identity-' + i + '.key'), id = await cli('keygen', '--out', key);
      return { key, id, bind, origin: 'http://' + bind, peer: id + '@http://' + bind };
    }));
    assert.equal(new Set(roles.map(role => role.id)).size, 7);
    const [a, b, ...buyers] = roles;
    const auditModule = join(dir, 'observe-posts.mjs');
    await writeFile(auditModule, `
import { channel } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
let submissions = 0;
const record = row => appendFileSync(process.env.SB_CAPACITY_AUDIT, JSON.stringify(row) + '\\n', { mode: 0o600 });
channel('http.client.request.start').subscribe(({ request }) => {
  if (request.method !== 'POST' || request.path !== '/v1/jobs') return;
  const destination = String(request.getHeader('host'));
  record({ event: 'submit', destination });
  if (++submissions > 1) {
    // Safety ceiling only: a second attempt is recorded and FAILS the smoke.
    // It can never be hidden or converted into a passing no-retry result.
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  request.once('response', response => record({ event: 'response', destination, status: response.statusCode }));
});
`);
    const sellerArgs = buyers.flatMap(buyer => ['--peer=' + buyer.peer]);
    await start(nodes, '--key', a.key, '--bind', a.bind, '--offer', '2', ...sellerArgs);
    const sellerAProcess = nodes.at(-1);
    await start(nodes, '--key', b.key, '--bind', b.bind, '--offer', '3', ...sellerArgs);
    for (const buyer of buyers) await start(nodes, '--key', buyer.key, '--bind', buyer.bind,
      '--peer=' + a.peer, '--peer=' + b.peer);
    for (const buyer of buyers) await eventually(async () => {
      const rows = JSON.parse(await cli('list', '--node', buyer.origin));
      return [a, b].every(seller => rows.some(env => env.publicKey === seller.id));
    }, 'both explicitly pinned sellers discovered', 80);

    function purchase(label, buyer, peers, prompt) {
      const audit = join(dir, label + '.jsonl');
      const args = ['--import', auditModule, entry, 'buy', '--node', buyer.origin,
        '--key', buyer.key, '--cap', String(cap), '--prompt', prompt,
        ...peers.map(peer => '--peer=' + peer.peer)];
      const child = spawn(process.execPath, args, {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', SB_CAPACITY_AUDIT: audit },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let firstResolve, doneResolve;
      const job = { label, buyer, peers, prompt, child, audit, frames: [], stderr: '', receipt: null,
        first: new Promise(resolve => { firstResolve = resolve; }),
        done: new Promise(resolve => { doneResolve = resolve; }) };
      purchases.push(job);
      let buffered = '', size = 0;
      const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
      child.once('error', error => { job.error = error; });
      child.stderr.on('data', bytes => { job.stderr = (job.stderr + bytes).slice(-8192); });
      child.stdout.on('data', bytes => {
        size += bytes.length;
        if (size > 64 * 1024) { job.error = new Error('oversized CLI output'); child.kill('SIGTERM'); return; }
        buffered += bytes.toString();
        for (let index; (index = buffered.indexOf('\n')) >= 0;) {
          const line = buffered.slice(0, index); buffered = buffered.slice(index + 1);
          try {
            const env = JSON.parse(line); job.frames.push(env);
            if (env.kind === 'chunk') firstResolve(env);
            if (env.kind === 'receipt') job.receipt = env;
          } catch (error) { job.error = error; child.kill('SIGTERM'); }
        }
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer); job.code = code; job.signal = signal;
        if (buffered) job.error = new Error('incomplete CLI frame');
        firstResolve(null); doneResolve(job);
      });
      return job;
    }
    async function audit(job, seller, status) {
      const rows = (await readFile(job.audit, 'utf8')).trim().split('\n').map(JSON.parse);
      const posts = rows.filter(row => row.event === 'submit');
      assert.equal(posts.length, 1, job.label + ': expected exactly one POST, no automatic retry/failover');
      assert.equal(posts[0].destination, seller.bind);
      assert.deepEqual(rows.filter(row => row.event === 'response').map(row => row.status), [status]);
      return posts.length;
    }
    function success(job, seller, price) {
      assert.ifError(job.error); assert.equal(job.code, 0); assert.equal(job.signal, null); assert.equal(job.stderr, '');
      assert.ok(job.frames.length > 1); assert.equal(job.frames.at(-1).kind, 'receipt');
      const receipt = verify(job.frames.at(-1), 'receipt', seller.id);
      const chunks = job.frames.slice(0, -1);
      const output = chunks.map((env, seq) => {
        const frame = verify(env, 'chunk', seller.id);
        assert.equal(frame.seq, seq); assert.equal(frame.requestHash, receipt.requestHash); return frame.text;
      }).join('');
      assert.equal(output, 'mock: ' + job.prompt); assert.equal(receipt.seq, chunks.length);
      assert.equal(receipt.outputHash, sha256(Buffer.from(output))); assert.equal(receipt.simulatedCharged, price);
      assert.ok(price <= cap); assert.equal(receipt.settlement, 'local-simulation-only');
      return receipt;
    }

    const holding = buyers.slice(0, capacity).map((buyer, i) => purchase('holding-' + i,
      buyer, [a], longPrompt('capacity buyer ' + i + ': ')));
    const firstChunks = await Promise.all(holding.map(job => job.first));
    for (const env of firstChunks) { assert.ok(env); assert.equal(verify(env, 'chunk', a.id).seq, 0); }
    const assertStillFour = () => assert.ok(holding.every(job => !job.receipt && job.code === undefined),
      'four-job overlap was not maintained; no new cohort or resubmission is attempted');
    assertStillFour();
    for (const job of holding) await audit(job, a, 200); // Positive controls for the observer.

    // Buyer 5 knows both sellers. The cheaper A is chosen, with no retry to B.
    const busy = purchase('busy-both-pinned', buyers[4], [a, b], 'one bounded busy probe');
    const parallelB = purchase('independent-while-busy', buyers[4], [b], 'independent seller while A is busy');
    await Promise.all([
      busy.done.then(() => { assertStillFour(); }),
      parallelB.first.then(env => { assert.ok(env); verify(env, 'chunk', b.id); assertStillFour(); }),
    ]);
    assert.ifError(busy.error); assert.equal(busy.code, 1); assert.equal(busy.signal, null);
    assert.equal(busy.frames.length, 0); assert.match(busy.stderr, /HTTP 429.*busy/);
    await audit(busy, a, 429);
    const parallelResult = await parallelB.done; assertStillFour();
    const parallelReceipt = success(parallelResult, b, 3);
    await audit(parallelB, b, 200);
    const holdingReceipts = [];
    for (const result of await Promise.all(holding.map(job => job.done))) {
      holdingReceipts.push(success(result, a, 2)); await audit(result, a, 200);
    }

    const interrupted = purchase('disconnect-both-pinned', buyers[4], [a, b], longPrompt('disconnect after first chunk: '));
    const partial = await interrupted.first;
    assert.ok(partial); const partialBody = verify(partial, 'chunk', a.id); assert.equal(partialBody.seq, 0);
    await stopNodes([sellerAProcess]);
    await interrupted.done;
    assert.ifError(interrupted.error); assert.equal(interrupted.code, 1); assert.equal(interrupted.signal, null);
    assert.ok(interrupted.frames.length > 0); assert.equal(interrupted.receipt, null);
    assert.ok(interrupted.frames.every(env => env.kind === 'chunk'));
    interrupted.frames.forEach((env, seq) => {
      const chunk = verify(env, 'chunk', a.id);
      assert.equal(chunk.seq, seq); assert.equal(chunk.requestHash, partialBody.requestHash);
    });
    assert.match(interrupted.stderr, /aborted|without a receipt|closed|hang up|reset|premature/i);
    await audit(interrupted, a, 200); // Headers/partial output are not a receipt.
    await assert.rejects(cli('list', '--node', a.origin), /ECONNREFUSED/);

    // New, explicit invocation with different input and B selected. This is not
    // an automatic retry of either submitted A job, and it has its own ID/cap.
    const afterDisconnect = purchase('independent-after-disconnect', buyers[4], [b], 'new independent job after A disconnects');
    const afterReceipt = success(await afterDisconnect.done, b, 3);
    await audit(afterDisconnect, b, 200);
    assert.ok(sellerAProcess.exitCode !== null || sellerAProcess.signalCode !== null);
    const receipts = [...holdingReceipts, parallelReceipt, afterReceipt];
    assert.equal(new Set([...receipts.map(r => r.requestHash), partialBody.requestHash]).size, 7);
    assert.equal(purchases.length, 8);
    let posts = 0;
    for (const job of purchases) {
      const rows = (await readFile(job.audit, 'utf8')).trim().split('\n').map(JSON.parse);
      posts += rows.filter(row => row.event === 'submit').length;
    }
    assert.equal(posts, 8);
    return {
      status: 'passed', bind: '127.0.0.1', independentlyKeyedBuyers: buyers.length, sellers: 2,
      boundedTraffic: { cohorts: 1, jobPOSTs: posts, maxPromptBytes: 512, responseLimitPerCLIBytes: 65536 },
      sellerA: { normalCLIDefaultConcurrency: capacity, simultaneousVerifiedFirstChunks: firstChunks.length,
        extraSubmissionStatus: 429, extraSubmissionReceipts: 0, completedHoldingReceipts: holdingReceipts.length },
      otherSeller: { verifiedWhileFourAStreamsOpen: true, verifiedAfterADisconnect: true },
      noAutomaticRetry: { busyInvocationPOSTs: 1, interruptedInvocationPOSTs: 1,
        automaticAlternatePOSTs: 0, diagnosticsObserverPositiveControls: true,
        unexpectedSecondPOSTWouldFailAndStopClient: true },
      interrupted: { verifiedPartialChunks: interrupted.frames.length, terminalReceipts: 0, exitCode: interrupted.code },
      receipts: { verified: receipts.length, simulatedCredits: receipts.reduce((sum, r) => sum + r.simulatedCharged, 0),
        perJobCap: cap, settlement: 'local-simulation-only' },
      limits: 'One small mock cohort on one host. No throughput, fairness, per-buyer quota, durable recovery or Internet-scale claim.',
    };
  } finally {
    try { await stopNodes([...purchases.map(job => job.child), ...nodes]); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
}
main().then(result => console.log(JSON.stringify({ ...result, cleanup: 'complete' }, null, 2)))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
