import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { AgentHistory } from '../src/agent-history.mjs';
import { LLAMA_SERVICE } from '../src/inference.mjs';
import { envelopeID, insist, loadKey, parsePeer, sha256, verify } from '../src/protocol.mjs';
import { exchange } from '../src/transport.mjs';
import { cli, eventually, ports, withNodes } from '../support/local-demo.mjs';

const invoke = promisify(execFile);
const statusScript = fileURLToPath(new URL('./agent-status.mjs', import.meta.url));
const MODEL_SHA = '66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739';
// Sorted [name, type, SHA-256-or-link-target] rows from every entry in the
// pinned b12994 archive (archive SHA-256 is documented in REAL-MODEL-PLAN.md).
const RUNTIME_SHA = '2b4d6c0f997c6f71d458e709683edf344bd42bb6e272f6ca496fc1ff9f9087c4';
let stage = 'configuration';

async function runtimeDigest(root) {
  const rows = [];
  for (const name of (await readdir(root)).sort()) {
    const path = join(root, name), info = await lstat(path);
    if (info.isSymbolicLink()) rows.push([name, 'link', await readlink(path)]);
    else {
      insist(info.isFile(), 'unexpected runtime entry');
      rows.push([name, 'file', sha256(await readFile(path))]);
    }
  }
  return sha256(Buffer.from(JSON.stringify(rows)));
}

async function main() {
  const { values } = parseArgs({ options: {
    history: { type: 'string' }, 'create-history': { type: 'boolean', default: false },
  } });
  insist(values.history && process.env.LLAMA_BIN && process.env.LLAMA_MODEL,
    'provide --history FILE, LLAMA_BIN and LLAMA_MODEL');
  const historyFile = resolve(values.history);
  const binary = await realpath(process.env.LLAMA_BIN), model = await realpath(process.env.LLAMA_MODEL);
  stage = 'artifact-pins';
  insist(basename(binary) === 'llama-server' && await runtimeDigest(dirname(binary)) === RUNTIME_SHA,
    'runner bundle does not match the pinned archive');
  insist((await stat(model)).size === 19077344 && sha256(await readFile(model)) === MODEL_SHA,
    'model does not match the pin');

  stage = 'history-guard';
  const history = new AgentHistory(historyFile, { create: values['create-history'] });
  let daemon, exited;
  try {
    // This is a one-request smoke, not a task-resumption or retry mechanism.
    const before = history.summary();
    insist(before.status === 'idle' && before.attempts === 0, 'use a fresh dedicated audit');
    const [bind] = await ports(1);
    const port = bind.split(':')[1], alias = 'silk-stories';
    stage = 'runner-start';
    daemon = spawn(binary, [
      '-m', model, '--alias', alias, '--host', '127.0.0.1', '--port', port,
      '-c', '512', '-t', '2', '-ngl', '0', '--no-webui',
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH } });
    exited = once(daemon, 'close');
    void exited.catch(() => {});
    // Drain local diagnostics without printing paths or generated text.
    daemon.stderr.resume();
    await eventually(async () => {
      insist(daemon.pid && daemon.exitCode === null && daemon.signalCode === null, 'local runner exited');
      try {
        const response = await exchange('http://' + bind, '/health', { timeout: 250 });
        const ready = response.statusCode === 200;
        response.destroy();
        return ready;
      } catch { return false; } // Read-only health polling; never repeats a job.
    }, 'pinned local runner readiness', 260);

    let outputBytes, chunkCount;
    await withNodes(async n => {
      await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length,
        'local model listing', 150);
      stage = 'signed-trade';
      const chunks = [];
      const result = await history.buy({
        node: n.buyerOrigin, peers: [parsePeer(n.sellerPeer)], key: loadKey(n.buyerKey),
        cap: 4, service: LLAMA_SERVICE, model: alias, prompt: 'Once upon a time', preflight: true,
        onChunk: envelope => chunks.push(envelope),
      });
      const receipt = verify(result.receipt, 'receipt', n.sellerID);
      const streamed = chunks.map((envelope, seq) => {
        const body = verify(envelope, 'chunk', n.sellerID);
        insist(body.seq === seq && body.requestHash === receipt.requestHash, 'wrong signed stream binding');
        return body.text;
      }).join('');
      insist(result.output === streamed && streamed.startsWith(', there was a little') && !streamed.startsWith('mock:'),
        'unexpected pinned model output');
      insist(receipt.seq === chunks.length && receipt.outputHash === sha256(Buffer.from(streamed)) &&
        receipt.simulatedCharged === 3 && receipt.settlement === 'local-simulation-only', 'invalid simulated receipt');
      const summary = history.summary();
      assert.deepEqual(summary, {
        mode: 'local-simulation-only', status: 'idle', attempts: 1, completed: 1,
        confirmedSimulatedSpend: 3, uncertainJobs: 0, uncertainCap: 0, receiptDigests: [envelopeID(result.receipt)],
      });
      outputBytes = Buffer.byteLength(streamed);
      chunkCount = chunks.length;
    }, {
      sellerArgs: ['--llama-model', alias, '--llama-port', port],
      buyerArgs: ['--bid-service', LLAMA_SERVICE, '--bid-model', alias],
    });

    history.close();
    stage = 'read-only-status';
    const bytesBefore = await readFile(historyFile);
    const entriesBefore = (await readdir(dirname(historyFile))).sort();
    const { stdout, stderr } = await invoke(process.execPath, [statusScript, '--history', historyFile], { timeout: 5000 });
    insist(stderr === '', 'unexpected status diagnostics');
    const report = JSON.parse(stdout);
    assert.deepEqual(report, {
      version: 1, mode: 'local-simulation-only', status: 'ready', attempts: 1, completed: 1,
      confirmedSimulatedSpend: 3, uncertainJobs: 0, uncertainCap: 0,
    });
    insist(!stdout.includes(historyFile) && !stdout.includes('receiptDigests'), 'unredacted status');
    assert.deepEqual(await readFile(historyFile), bytesBefore);
    assert.deepEqual((await readdir(dirname(historyFile))).sort(), entriesBefore);
    console.log(JSON.stringify({
      mode: 'local-simulation-only', status: 'passed', modelRequests: 1, outputBytes, chunks: chunkCount,
      receiptVerified: true, history: report, statusReadOnly: true, automaticRetry: false,
    }));
  } finally {
    history.close();
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGTERM');
      const limit = setTimeout(() => daemon.kill('SIGKILL'), 1000);
      try { await exited; } finally { clearTimeout(limit); }
    }
    // Preserve the supplied audit on both success and failure. Never clear an unknown marker.
  }
}

main().catch(() => {
  console.error(JSON.stringify({ mode: 'local-simulation-only', status: 'failed', stage, automaticRetry: false }));
  process.exitCode = 1;
});
