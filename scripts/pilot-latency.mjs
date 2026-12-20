#!/usr/bin/env node
// Bounded local pilot timings; this is not a model or public-network benchmark.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { availableParallelism, arch, cpus, loadavg, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cli, eventually, ports, withNodes } from '../support/local-demo.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { LLAMA_SERVICE } from '../src/inference.mjs';
import { checkListing, insist, loadKey, parsePeer, verify } from '../src/protocol.mjs';
import { exchange } from '../src/transport.mjs';

const self = fileURLToPath(import.meta.url), repo = resolve(dirname(self), '..');
const MODEL = 'silk-stories', TRADES = 6, LOOPS = 2, WALL_MS = 480_000;
const INPUTS = ['PILOT_LLAMA_ARCHIVE', 'PILOT_LLAMA_MODEL', 'PILOT_FOUNDRY_ARCHIVE', 'PILOT_SOLC', 'X402_EVM'];
const PINS = {
  llama: 'ea00e343f1c68645d38dd42198cecb8139bc48c4c37f4156205cb87ab468b9fb',
  weights: '66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739',
  foundry: '577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc',
  solc: '9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25',
  x402: 'a7aee5c8a514e940048e68bf084edaa8eb77f569',
};
const UNCHANGED = ['scripts/llama-settlement-smoke.mjs', 'scripts/anvil-trade-smoke.sh',
  'scripts/settlement-fixture.mjs', 'support/local-demo.mjs', 'src/buyer.mjs'];
const ms = n => Math.round(n * 100) / 100;
export function summarize(rows, field) {
  const values = rows.filter(row => row.status === 'pass' && Number.isFinite(row[field]))
    .map(row => row[field]).sort((a, b) => a - b);
  if (!values.length) return { samples: 0, minMs: null, medianMs: null, meanMs: null, maxMs: null };
  const n = values.length, mid = Math.floor(n / 2);
  return { samples: n, minMs: values[0], medianMs: ms(n % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2),
    meanMs: ms(values.reduce((a, b) => a + b, 0) / n), maxMs: values.at(-1) };
}
async function optionalText(path) {
  try { return (await readFile(path, 'utf8')).trim(); } catch { return null; }
}
async function environment() {
  const cpuMax = await optionalText('/sys/fs/cgroup/cpu.max');
  const match = cpuMax?.match(/^(max|[0-9]+) ([0-9]+)$/);
  return { node: process.version, platform: platform(), arch: arch(), kernel: release(),
    cpuModel: cpus()[0]?.model ?? null, logicalCpusReported: cpus().length,
    availableParallelism: availableParallelism(), totalMemoryReportedBytes: totalmem(),
    cgroupCpuQuotaCores: match && match[1] !== 'max' ? Number(match[1]) / Number(match[2]) : null,
    cgroupQuotaState: !match ? 'unavailable' : match[1] === 'max' ? 'unlimited_reported' : 'reported',
    loadAverageBefore: loadavg(), loadAverageAfter: null, exclusiveCpuEstablished: false };
}
async function hashes() {
  return Object.fromEntries(await Promise.all(UNCHANGED.map(async path =>
    [path, createHash('sha256').update(await readFile(join(repo, path))).digest('hex')])));
}
function blankReport() {
  return { schema: 'silkbroad-pilot-latency/v1', result: 'incomplete', scope: 'local-synthetic-mock-token-only',
    startedAt: new Date().toISOString(), finishedAt: null, wallMs: null, source: null, environment: null,
    inputs: PINS,
    workload: { tradeSamplesPlanned: TRADES, repeatSamplesPlanned: TRADES - 1, closedLoopsPlanned: LOOPS,
      cpuThreads: 2, contextTokens: 512, maxOutputTokens: 32, temperature: 0, serial: true,
      input: 'fixed_synthetic_same_prompt', trueColdCacheMeasured: false },
    bounds: { wallMs: WALL_MS, daemonReadyMs: 15_000, closedLoopMsEach: 150_000 },
    stages: Object.fromEntries(['assetPreparation', 'daemonReady', 'peerSetupAndDiscovery', 'peerCleanup', 'daemonStop']
      .map(name => [name, { status: 'not_run', durationMs: null }])),
    trades: Array.from({ length: TRADES }, (_, i) => ({ sample: i + 1,
      mode: i ? 'repeat_same_daemon' : 'first_trade_fresh_daemon', status: 'not_run',
      firstVerifiedChunkMs: null, verifiedReceiptMs: null, elapsedMs: null,
      verifiedChunks: null, outputBytes: null, failure: null })),
    closedLoops: Array.from({ length: LOOPS }, (_, i) => ({ sample: i + 1, status: 'not_run',
      mode: 'fresh_process_full_closed_loop', elapsedMs: null, receiptLinked: false, failure: null })),
    summary: null, codeUnchanged: null, errors: [],
    uncertainty: ['shared_cpu_not_excluded', 'cpu_quota_may_be_unavailable', 'os_page_cache_not_controlled',
      'daemon_internal_warmup_not_instrumented', 'same_prompt_cache_reuse_possible',
      'first_chunk_is_application_chunk_not_token', 'closed_loop_internal_stages_not_instrumented',
      'small_sample_no_tail_or_slo_claim', 'no_network_or_model_quality_benchmark'],
    releaseAuthorized: false };
}

async function measure() {
  const inputs = Object.fromEntries(INPUTS.map(name => [name, process.env[name]]));
  const report = blankReport(), began = performance.now();
  report.environment = await environment();
  const count = INPUTS.filter(name => inputs[name]).length;
  if (count !== INPUTS.length) {
    report.errors.push({ stage: 'inputs', reason: count ? 'partial_input_group' : 'missing_inputs' });
    report.result = count ? 'fail' : 'incomplete';
    report.finishedAt = new Date().toISOString(); report.wallMs = ms(performance.now() - began);
    console.log(JSON.stringify(report, null, 2)); return count ? 1 : 2;
  }
  const temp = await mkdtemp(join(tmpdir(), 'silkbroad-latency-'));
  const env = { PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    HOME: join(temp, 'home'), TMPDIR: join(temp, 'tmp'), LC_ALL: 'C', RAYON_NUM_THREADS: '2',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' };
  await mkdir(env.HOME); await mkdir(env.TMPDIR);
  process.env = { ...env };
  const abort = new AbortController(), children = new Set();
  const stop = item => { try { process.kill(-item.child.pid, 'SIGTERM'); } catch {} };
  const cancel = () => { abort.abort(); for (const item of children) stop(item); };
  const overall = setTimeout(cancel, WALL_MS);
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  function owned(command, args, extra = {}) {
    insist(!abort.signal.aborted, 'measurement cancelled');
    const child = spawn(command, args, { cwd: repo, env: { ...env, ...extra }, detached: true,
      stdio: ['pipe', 'pipe', 'pipe'] });
    const item = { child, spawnFailed: false, closed: null };
    item.closed = new Promise(done => {
      child.once('error', () => { item.spawnFailed = true; });
      child.once('close', (code, signal) => { children.delete(item); done({ code, signal }); });
    });
    child.stdin.on('error', () => {}); child.stdin.end();
    children.add(item); return item;
  }
  async function invoke(command, args, budgetMs = 10_000, extra = {}) {
    const start = performance.now(), item = owned(command, args, extra);
    let stdout = '', stderr = '', bytes = 0, limit = false, timeout = false;
    const collect = which => chunk => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) { limit = true; stop(item); return; }
      if (which === 'out') stdout += chunk; else stderr += chunk;
    };
    item.child.stdout.on('data', collect('out')); item.child.stderr.on('data', collect('err'));
    const timer = setTimeout(() => { timeout = true; stop(item); }, budgetMs);
    const kill = setTimeout(() => { try { process.kill(-item.child.pid, 'SIGKILL'); } catch {} }, budgetMs + 10_000);
    try {
      const { code, signal } = await item.closed;
      return { ok: code === 0 && !item.spawnFailed && !timeout && !limit, code, signal,
        elapsedMs: ms(performance.now() - start), stdout, stderr,
        reason: abort.signal.aborted ? 'cancelled_or_wall_limit' : timeout ? 'subprocess_timeout' : limit ? 'subprocess_output_limit' :
          item.spawnFailed ? 'subprocess_start_failed' : 'subprocess_failed' };
    } finally { clearTimeout(timer); clearTimeout(kill); }
  }
  async function checked(command, args) {
    const out = await invoke(command, args);
    insist(out.ok, 'local preparation failed'); return out.stdout.trim();
  }
  const before = await hashes();
  let stage = 'source-metadata', activeStageStart = null, daemon = null;
  try {
    let checkout = null, dirty = null, provenance = 'unavailable';
    try {
      const root = await checked('git', ['-C', repo, 'rev-parse', '--show-toplevel']);
      const head = await checked('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD']);
      if (resolve(root) === repo && /^[0-9a-f]{40}$/.test(head)) {
        checkout = head; dirty = Boolean(await checked('git', ['-C', repo, 'status', '--porcelain']));
        provenance = 'git_checkout';
      }
    } catch {}
    report.source = { checkout, dirty, provenance,
      measurementScriptSha256: createHash('sha256').update(await readFile(self)).digest('hex'),
      existingHarnessSha256: before };
    stage = 'assetPreparation'; activeStageStart = performance.now();
    async function pinned(path, name, expected) {
      insist(isAbsolute(path) && (await stat(path)).isFile(), 'expected staged absolute file');
      const hash = createHash('sha256');
      await pipeline(createReadStream(path), new Transform({ transform(chunk, _enc, done) {
        hash.update(chunk); done(null, chunk);
      } }), createWriteStream(join(temp, name), { flags: 'wx', mode: 0o600 }), { signal: abort.signal });
      insist(hash.digest('hex') === expected, 'wrong staged pin');
    }
    await pinned(inputs.PILOT_LLAMA_ARCHIVE, 'llama.tar.gz', PINS.llama);
    await pinned(inputs.PILOT_LLAMA_MODEL, 'model.gguf', PINS.weights);
    await pinned(inputs.PILOT_FOUNDRY_ARCHIVE, 'foundry.tar.gz', PINS.foundry);
    await pinned(inputs.PILOT_SOLC, 'solc', PINS.solc);
    insist(isAbsolute(inputs.X402_EVM) && (await stat(inputs.X402_EVM)).isDirectory(), 'expected staged x402');
    insist(await checked('git', ['-C', inputs.X402_EVM, 'rev-parse', 'HEAD']) === PINS.x402, 'wrong x402 pin');
    await mkdir(join(temp, 'llama'));
    await checked('tar', ['-xzf', join(temp, 'llama.tar.gz'), '-C', join(temp, 'llama')]);
    report.stages[stage] = { status: 'pass', durationMs: ms(performance.now() - activeStageStart) };
    stage = 'daemonReady'; activeStageStart = performance.now();
    const [bind] = await ports(1), port = bind.split(':')[1];
    daemon = owned(join(temp, 'llama/llama-b12994/llama-server'), [
      '-m', join(temp, 'model.gguf'), '--alias', MODEL, '--host', '127.0.0.1', '--port', port,
      '-c', '512', '-t', '2', '-ngl', '0', '--no-webui',
    ]);
    daemon.child.stdout.resume(); daemon.child.stderr.resume();
    let ready = false;
    while (performance.now() - activeStageStart < 15_000) {
      insist(!abort.signal.aborted && !daemon.spawnFailed && daemon.child.exitCode === null, 'daemon unavailable');
      try {
        const response = await exchange('http://' + bind, '/health', { timeout: 250, signal: abort.signal });
        ready = response.statusCode === 200; response.destroy();
      } catch {}
      if (ready) break;
      await sleep(25);
    }
    insist(ready, 'daemon readiness deadline');
    report.stages[stage] = { status: 'pass', durationMs: ms(performance.now() - activeStageStart) };
    stage = 'peerSetupAndDiscovery'; activeStageStart = performance.now();
    let lastTradeEnd = null;
    await withNodes(async n => {
      const offer = await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin))
        .find(ad => ad.publicKey === n.sellerID && ad.body?.service === LLAMA_SERVICE &&
          ad.body?.details?.model === MODEL), 'latency model offer', 150);
      checkListing(offer, { peer: parsePeer(n.sellerPeer) });
      insist(offer.body.details.execution === 'llama-cpp-loopback' && offer.body.terms.price === 3,
        'unexpected model offer');
      report.stages.peerSetupAndDiscovery = { status: 'pass', durationMs: ms(performance.now() - activeStageStart) };
      const key = loadKey(n.buyerKey), peer = parsePeer(n.sellerPeer);
      stage = 'trades'; activeStageStart = null;
      for (const row of report.trades) {
        if (abort.signal.aborted || daemon.child.exitCode !== null) break;
        row.status = 'fail';
        const start = performance.now();
        let chunks = 0;
        try {
          const job = makeJob(offer, key, 4, { prompt: 'Once upon a time' });
          const result = await requestJob(peer, offer, job, () => {
            if (row.firstVerifiedChunkMs === null) row.firstVerifiedChunkMs = ms(performance.now() - start);
            chunks++;
          }, abort.signal);
          row.verifiedReceiptMs = ms(performance.now() - start);
          const receipt = verify(result.receipt, 'receipt', n.sellerID);
          insist(result.output.startsWith(', there was a little') && receipt.simulatedCharged === 3,
            'unexpected verified model result');
          row.verifiedChunks = chunks; row.outputBytes = Buffer.byteLength(result.output);
          row.status = 'pass';
        } catch {
          row.failure = abort.signal.aborted ? 'cancelled_or_wall_limit' : 'trade_verification_failed';
        } finally { row.elapsedMs = ms(performance.now() - start); }
      }
      lastTradeEnd = performance.now();
    }, { sellerArgs: ['--llama-model', MODEL, '--llama-port', port] });
    stage = 'peerCleanup'; activeStageStart = lastTradeEnd;
    report.stages.peerCleanup = { status: 'pass', durationMs: ms(performance.now() - lastTradeEnd) };
    stage = 'daemonStop'; activeStageStart = performance.now();
    stop(daemon);
    const hard = setTimeout(() => { try { process.kill(-daemon.child.pid, 'SIGKILL'); } catch {} }, 1500);
    try { await daemon.closed; } finally { clearTimeout(hard); }
    report.stages.daemonStop = { status: 'pass', durationMs: ms(performance.now() - activeStageStart) };
    stage = 'closedLoops'; activeStageStart = null;
    const staged = { PILOT_LLAMA_ARCHIVE: join(temp, 'llama.tar.gz'), PILOT_LLAMA_MODEL: join(temp, 'model.gguf'),
      PILOT_FOUNDRY_ARCHIVE: join(temp, 'foundry.tar.gz'), PILOT_SOLC: join(temp, 'solc'), X402_EVM: inputs.X402_EVM };
    for (const row of report.closedLoops) {
      if (abort.signal.aborted) break;
      const out = await invoke(process.execPath, [join(repo, 'scripts/llama-settlement-smoke.mjs'), '--run'], 150_000, staged);
      row.elapsedMs = out.elapsedMs; row.status = 'fail';
      if (!out.ok) { row.failure = out.reason; continue; }
      try {
        const v = JSON.parse(out.stdout), a = v.actual;
        insist(v.schema === 'silkbroad-llama-settlement-local/v1' && v.result === 'PASS' &&
          a.service === LLAMA_SERVICE && a.model === MODEL && a.receiptId === a.approvedReceiptId &&
          a.credits === 3 && a.mockAtoms === '3000' && a.voucherCeiling === '3000' &&
          a.totalClaimed === '3000' && a.sellerReceived === '3000' && a.buyerRecovered === '7000' &&
          a.contractRemaining === '0' && v.releaseAuthorized === false, 'linked evidence failed');
        row.status = 'pass'; row.receiptLinked = true;
      } catch { row.failure = 'linked_evidence_invalid'; }
    }
  } catch {
    if (report.stages[stage]) report.stages[stage] = { status: 'fail',
      durationMs: activeStageStart === null ? null : ms(performance.now() - activeStageStart) };
    report.errors.push({ stage, reason: abort.signal.aborted ? 'cancelled_or_wall_limit' : 'stage_failed' });
  } finally {
    clearTimeout(overall); process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
    for (const item of children) stop(item);
    await Promise.all([...children].map(async item => {
      const kill = setTimeout(() => { try { process.kill(-item.child.pid, 'SIGKILL'); } catch {} }, 1500);
      try { await item.closed; } finally { clearTimeout(kill); }
    }));
    await rm(temp, { recursive: true, force: true });
  }
  try { report.codeUnchanged = JSON.stringify(await hashes()) === JSON.stringify(before); }
  catch { report.codeUnchanged = false; }
  if (abort.signal.aborted && !report.errors.some(error => error.reason === 'cancelled_or_wall_limit')) {
    report.errors.push({ stage: 'run', reason: 'cancelled_or_wall_limit' });
  }
  const first = report.trades.slice(0, 1), repeat = report.trades.slice(1);
  report.summary = {
    successfulSamplesOnly: true, tradeAttempts: report.trades.filter(r => r.status !== 'not_run').length,
    tradesPassed: report.trades.filter(r => r.status === 'pass').length,
    tradesFailed: report.trades.filter(r => r.status === 'fail').length,
    tradesNotRun: report.trades.filter(r => r.status === 'not_run').length,
    firstTrade: { firstVerifiedChunk: summarize(first, 'firstVerifiedChunkMs'), verifiedReceipt: summarize(first, 'verifiedReceiptMs') },
    repeatTrades: { firstVerifiedChunk: summarize(repeat, 'firstVerifiedChunkMs'), verifiedReceipt: summarize(repeat, 'verifiedReceiptMs') },
    closedLoopAttempts: report.closedLoops.filter(r => r.status !== 'not_run').length,
    closedLoopsPassed: report.closedLoops.filter(r => r.status === 'pass').length,
    closedLoopsFailed: report.closedLoops.filter(r => r.status === 'fail').length,
    closedLoopsNotRun: report.closedLoops.filter(r => r.status === 'not_run').length,
    closedLoop: summarize(report.closedLoops, 'elapsedMs'),
  };
  report.result = report.errors.length === 0 && report.codeUnchanged &&
    Object.values(report.stages).every(row => row.status === 'pass') &&
    report.trades.every(row => row.status === 'pass') && report.closedLoops.every(row => row.status === 'pass') ? 'pass' : 'fail';
  report.environment.loadAverageAfter = loadavg();
  report.finishedAt = new Date().toISOString(); report.wallMs = ms(performance.now() - began);
  console.log(JSON.stringify(report, null, 2));
  return report.result === 'pass' ? 0 : 1;
}

async function selfTest() {
  const { default: assert } = await import('node:assert/strict');
  assert.equal(summarize([], 'ms').samples, 0);
  assert.equal(summarize([{ status: 'pass', ms: 2 }], 'ms').medianMs, 2);
  assert.equal(summarize([1, 3, 7].map(ms => ({ status: 'pass', ms })), 'ms').medianMs, 3);
  assert.equal(summarize([1, 3].map(ms => ({ status: 'pass', ms })), 'ms').medianMs, 2);
  const mixed = summarize([{ status: 'fail', ms: 999, error: 'SECRET' },
    { status: 'not_run', ms: 888 }, { status: 'pass', ms: 4 }], 'ms');
  assert.equal(mixed.samples, 1); assert.equal(mixed.meanMs, 4);
  assert.ok(!JSON.stringify(mixed).includes('SECRET'));
  assert.equal(blankReport().trades.length, TRADES);
  assert.equal(blankReport().closedLoops.length, LOOPS);
  console.log(JSON.stringify({ selfTest: 'pass', controls: 8, runtimeEvidence: false }));
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/pilot-latency.mjs --run | --self-test\n' +
      'Six serial CPU-model trades, two full linked loops; all five PILOT inputs required. No downloads.'); return;
  }
  if (args.length === 1 && args[0] === '--self-test') { await selfTest(); return; }
  if (args.length === 1 && args[0] === '--measure-isolated') { process.exitCode = await measure(); return; }
  if (args.length !== 1 || args[0] !== '--run') { console.error('Explicit --run required; see --help'); process.exitCode = 64; return; }
  const env = { PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C' };
  for (const name of INPUTS) if (process.env[name]) env[name] = process.env[name];
  const child = spawn(process.execPath, [self, '--measure-isolated'], { cwd: repo, env, stdio: 'inherit' });
  const forward = () => child.kill('SIGTERM');
  process.once('SIGINT', forward); process.once('SIGTERM', forward);
  try { const result = await new Promise(done => { child.once('error', () => done(1));
    child.once('close', code => done(code ?? 130)); }); process.exitCode = result;
  } finally { process.removeListener('SIGINT', forward); process.removeListener('SIGTERM', forward); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('FAIL: local timing setup failed; no measurement pass'); process.exitCode = 1; });
}
