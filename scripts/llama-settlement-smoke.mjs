#!/usr/bin/env node
// Optional local CPU-model -> verified receipt -> mock-token settlement rehearsal.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, cp, mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cli, eventually, ports, withNodes } from '../support/local-demo.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { LLAMA_SERVICE, MAX_OUTPUT, MAX_OUTPUT_FRAMES, MAX_CHUNK } from '../src/inference.mjs';
import {
  checkJob, checkListing, clock, envelopeID, insist, integer, keys, loadKey,
  parsePeer, publicID, sha256, sign, string, verify,
} from '../src/protocol.mjs';
import { exchange, readBytes } from '../src/transport.mjs';

const MODEL = 'silk-stories';
const PIN = {
  llama: 'ea00e343f1c68645d38dd42198cecb8139bc48c4c37f4156205cb87ab468b9fb',
  weights: '66967fbece6dbe97886593fdbb73589584927e29119ec31f08090732d1861739',
  foundry: '577ba5548f74748c7e75bd324a98084b8812b1a34001b5c9527c832975ad06bc',
  solc: '9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25',
  x402: 'a7aee5c8a514e940048e68bf084edaa8eb77f569',
};
const DEPS = {
  'forge-std': '1801b0541f4fda118a10798fd3486bb7051c5dd6',
  'openzeppelin-contracts': 'fcbae5394ae8ad52d8e580a3477db99814b9d565',
  permit2: 'cc56ad0f3439c502c246fc5cfcc3db92bb8b7219',
};
const FILES = ['PILOT_LLAMA_ARCHIVE', 'PILOT_LLAMA_MODEL', 'PILOT_FOUNDRY_ARCHIVE', 'PILOT_SOLC', 'X402_EVM'];
const self = fileURLToPath(import.meta.url);
const repo = resolve(dirname(self), '..');
const schema = 'silkbroad-llama-settlement-fixture/v1';

// A transcript check, not proof of an arbitrary daemon's weights. The --run
// controller owns the pinned daemon and compares this receipt with the approval.
export function verifyModelFixture(f) {
  keys(f, 'schema', 'seller', 'buyer', 'verifiedAt', 'offer', 'job', 'chunks', 'receipt', 'receiptId',
    'mockedPriceAtoms', 'modelEvidence');
  insist(f.schema === schema, 'wrong model fixture schema');
  integer(f.verifiedAt, 1, clock() + 5, 'fixture verification time');
  keys(f.modelEvidence, 'service', 'model', 'execution', 'runnerArchiveSha256', 'weightsSha256');
  const m = f.modelEvidence;
  insist(m.service === LLAMA_SERVICE && m.model === MODEL && m.execution === 'llama-cpp-loopback' &&
    m.runnerArchiveSha256 === PIN.llama && m.weightsSha256 === PIN.weights, 'wrong pinned model evidence');
  insist(f.buyer !== f.seller, 'fixture identities must differ');
  const offer = checkListing(f.offer, { now: f.verifiedAt });
  insist(f.offer.publicKey === f.seller && offer.side === 'offer' && offer.service === LLAMA_SERVICE &&
    offer.details.model === MODEL && offer.details.execution === m.execution && offer.terms.price === 3,
  'offer does not match CPU model or fixed price');
  const job = checkJob(f.job, f.seller, f.verifiedAt);
  insist(f.job.publicKey === f.buyer && job.offerId === envelopeID(f.offer) &&
    job.service === LLAMA_SERVICE && job.maxCredits === 4 && job.input.prompt === 'Once upon a time',
  'job does not match CPU-model offer');
  keys(job.input, 'prompt');
  const requestHash = envelopeID(f.job);
  insist(Array.isArray(f.chunks) && f.chunks.length > 0 && f.chunks.length <= MAX_OUTPUT_FRAMES,
    'missing or excessive model chunks');
  let output = '';
  for (const [seq, envelope] of f.chunks.entries()) {
    const body = verify(envelope, 'chunk', f.seller);
    keys(body, 'requestHash', 'seq', 'text');
    insist(body.requestHash === requestHash && body.seq === seq, 'wrong model chunk binding');
    string(body.text, 1, MAX_CHUNK, 'model chunk');
    output += body.text;
    insist(Buffer.byteLength(output) <= MAX_OUTPUT, 'model output too large');
  }
  const receipt = verify(f.receipt, 'receipt', f.seller);
  keys(receipt, 'requestHash', 'seq', 'outputHash', 'simulatedCharged', 'settlement');
  insist(receipt.requestHash === requestHash && receipt.seq === f.chunks.length &&
    receipt.outputHash === sha256(Buffer.from(output)), 'receipt does not match complete model stream');
  insist(output.startsWith(', there was a little') && !output.startsWith('mock:'),
    'unexpected pinned CPU-model output');
  insist(receipt.simulatedCharged === 3 && receipt.settlement === 'local-simulation-only' &&
    f.mockedPriceAtoms === 3000 && f.receiptId === '0x' + envelopeID(f.receipt),
  'wrong model receipt identity or fixed mock amount');
  return {
    receiptId: f.receiptId, seller: f.seller, receipt: f.receipt, mockedPriceAtoms: 3000,
    modelEvidence: { ...m, requestHash, outputHash: receipt.outputHash, credits: 3 },
  };
}

function rejectionControls(f) {
  const changes = [
    x => { x.modelEvidence.model = 'wrong-model'; },
    x => { x.modelEvidence.service = 'inference/mock-v1'; },
    x => { x.modelEvidence.weightsSha256 = '0'.repeat(64); },
    x => { x.offer.body.details.model = 'wrong-model'; },
    x => { x.job.body.offerId = '0'.repeat(64); },
    x => { x.receipt.body.requestHash = '0'.repeat(64); },
    x => { x.chunks[0].body.text += 'tampered'; },
    x => { x.chunks.pop(); },
    x => { x.receipt.body.simulatedCharged = 4; },
    x => { x.receiptId = '0x' + '0'.repeat(64); },
    x => { x.mockedPriceAtoms = 4000; },
  ];
  for (const mutate of changes) {
    const bad = structuredClone(f); mutate(bad);
    let rejected = false;
    try { verifyModelFixture(bad); } catch { rejected = true; }
    insist(rejected, 'receipt mismatch control unexpectedly accepted');
  }
  return changes.length;
}


export async function sourceProvenance(directory, inspect) {
  const unknown = reason => ({ workingTreeCheckout: null, workingTreeChangesPresent: null,
    provenance: 'unavailable', provenanceReason: reason });
  try {
    const top = await inspect(['rev-parse', '--show-toplevel']);
    if (resolve(top) !== resolve(directory)) return unknown('not_this_checkout');
    const checkout = await inspect(['rev-parse', '--verify', 'HEAD']);
    if (!/^[0-9a-f]{40}$/.test(checkout)) return unknown('invalid_checkout');
    const status = await inspect(['status', '--porcelain']);
    return { workingTreeCheckout: checkout, workingTreeChangesPresent: Boolean(status),
      provenance: 'git_checkout', provenanceReason: null };
  } catch { return unknown('git_metadata_unavailable'); }
}

const FAILURE_REASONS = new Set(['subprocess_failed', 'subprocess_start_failed',
  'subprocess_timeout', 'subprocess_output_limit', 'blocked_dependency_operation']);
const FAILURE_STAGES = new Set(['input-validation', 'committed-upstream',
  'cpu-model-trade', 'receipt-linked-anvil', 'linked-evidence-validation', 'source-provenance']);
export function failureDiagnostic(stage, error) {
  return { schema: 'silkbroad-llama-settlement-failure/v1', result: 'FAIL',
    stage: FAILURE_STAGES.has(stage) ? stage : 'unknown',
    reason: FAILURE_REASONS.has(error?.failureReason) ? error.failureReason : 'verification_failed',
    subprocessExitCode: Number.isInteger(error?.subprocessExitCode) && error.subprocessExitCode >= 0 && error.subprocessExitCode <= 255 ? error.subprocessExitCode : null,
    subprocessSignal: ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGQUIT', 'SIGPIPE', 'SIGXCPU', 'SIGXFSZ'].includes(error?.subprocessSignal) ? error.subprocessSignal : null };
}
function subprocessFailure(reason, code = null, signal = null) {
  return Object.assign(new Error('local subprocess failed'),
    { failureReason: reason, subprocessExitCode: code, subprocessSignal: signal });
}

async function selfTest() {
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const buyerKey = generateKeyPairSync('ed25519').privateKey;
  const seller = publicID(sellerKey), buyer = publicID(buyerKey), now = clock();
  const offer = sign('listing', { side: 'offer', service: LLAMA_SERVICE, origin: 'http://127.0.0.1:1234',
    terms: { unit: 'simulated-credit/job', price: 3 },
    details: { model: MODEL, execution: 'llama-cpp-loopback' }, issuedAt: now, expiresAt: now + 120 }, sellerKey);
  const job = makeJob(offer, buyerKey, 4, { prompt: 'Once upon a time' });
  const requestHash = envelopeID(job), text = ', there was a little synthetic control';
  const chunks = [sign('chunk', { requestHash, seq: 0, text }, sellerKey)];
  const receipt = sign('receipt', { requestHash, seq: 1, outputHash: sha256(Buffer.from(text)),
    simulatedCharged: 3, settlement: 'local-simulation-only' }, sellerKey);
  const f = { schema, seller, buyer, verifiedAt: now, offer, job, chunks, receipt,
    receiptId: '0x' + envelopeID(receipt), mockedPriceAtoms: 3000,
    modelEvidence: { service: LLAMA_SERVICE, model: MODEL, execution: 'llama-cpp-loopback',
      runnerArchiveSha256: PIN.llama, weightsSha256: PIN.weights } };
  verifyModelFixture(f);
  const count = rejectionControls(f);
  // Re-sign mismatches too, so rejection is not merely a bad-signature test.
  const wrongJob = structuredClone(f);
  wrongJob.job = sign('job', { ...job.body, service: 'inference/mock-v1' }, buyerKey);
  let rejected = false;
  try { verifyModelFixture(wrongJob); } catch { rejected = true; }
  insist(rejected, 'validly signed wrong service accepted');
  const other = structuredClone(f);
  other.receipt = sign('receipt', { ...receipt.body, requestHash: 'f'.repeat(64) }, sellerKey);
  other.receiptId = '0x' + envelopeID(other.receipt);
  rejected = false;
  try { verifyModelFixture(other); } catch { rejected = true; }
  insist(rejected, 'validly signed wrong request accepted');
  const wrongModel = structuredClone(f);
  wrongModel.offer = sign('listing', { ...offer.body, details: { ...offer.body.details, model: 'wrong-model' } }, sellerKey);
  rejected = false;
  try { verifyModelFixture(wrongModel); } catch { rejected = true; }
  insist(rejected, 'validly signed wrong model offer accepted');
  const wrongPrice = structuredClone(f);
  wrongPrice.receipt = sign('receipt', { ...receipt.body, simulatedCharged: 4 }, sellerKey);
  wrongPrice.receiptId = '0x' + envelopeID(wrongPrice.receipt);
  rejected = false;
  try { verifyModelFixture(wrongPrice); } catch { rejected = true; }
  insist(rejected, 'validly signed wrong price receipt accepted');

  const { default: assert } = await import('node:assert/strict');
  const missing = await sourceProvenance('/fixture', async () => { throw new Error('SECRET_PATH_RPC'); });
  assert.equal(missing.workingTreeCheckout, null);
  assert.equal(missing.workingTreeChangesPresent, null);
  assert.equal(missing.provenance, 'unavailable');
  const inspect = status => async args => args.includes('--show-toplevel') ? '/fixture' :
    args.includes('--verify') ? 'a'.repeat(40) : status;
  assert.equal((await sourceProvenance('/fixture', inspect(''))).workingTreeChangesPresent, false);
  assert.equal((await sourceProvenance('/fixture', inspect(' M SECRET_PATH'))).workingTreeChangesPresent, true);
  assert.equal((await sourceProvenance('/fixture', async () => '/parent')).provenanceReason, 'not_this_checkout');
  assert.equal((await sourceProvenance('/fixture', async args =>
    args.includes('--show-toplevel') ? '/fixture' : 'SECRET_REVISION')).provenanceReason, 'invalid_checkout');
  const diagnostic = failureDiagnostic('receipt-linked-anvil',
    Object.assign(new Error('SECRET_PROMPT_RPC_PATH'), { failureReason: 'subprocess_failed', subprocessExitCode: 7 }));
  assert.equal(diagnostic.reason, 'subprocess_failed');
  assert.equal(diagnostic.subprocessExitCode, 7);
  assert.ok(!JSON.stringify([missing, diagnostic]).includes('SECRET'));
  console.log(JSON.stringify({ selfTest: 'pass', controls: count + 11, runtimeEvidence: false }));

}

async function closedLoop() {
  const inputs = Object.fromEntries(FILES.map(name => [name, process.env[name]]));
  const supplied = FILES.filter(name => inputs[name]);
  if (!supplied.length) { console.log('INCOMPLETE: five pinned local inputs required; no model or chain started'); return 2; }
  insist(supplied.length === FILES.length, 'partial pinned input group');
  const temp = await mkdtemp(join(tmpdir(), 'silkbroad-llama-settlement-'));
  const children = new Set();
  let aborted = false, stage = 'input-validation';
  const env = {
    PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    HOME: join(temp, 'home'), TMPDIR: join(temp, 'tmp'), LC_ALL: 'C', RAYON_NUM_THREADS: '2',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
  };
  await mkdir(env.HOME); await mkdir(env.TMPDIR);
  // Helpers spawn CLI processes, so clear the controller environment as well.
  process.env = { ...env };
  const stop = child => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} };
  const interrupt = () => { aborted = true; for (const child of children) stop(child); };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  function start(command, args, extra = {}) {
    insist(!aborted, 'interrupted');
    const child = spawn(command, args, { cwd: repo, env: { ...env, ...extra }, detached: true,
      stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    child.once('close', () => children.delete(child));
    return child;
  }
  async function run(command, args, { extra = {}, seconds = 180 } = {}) {
    const child = start(command, args, extra);
    let stdout = '', length = 0, timedOut = false;
    child.stdout.on('data', b => { length += b.length; if (length > 1024 * 1024) stop(child); else stdout += b; });
    child.stderr.on('data', b => { length += b.length; if (length > 1024 * 1024) stop(child); });
    child.stdin.end();
    const timer = setTimeout(() => { timedOut = true; stop(child); }, seconds * 1000);
    const hard = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, seconds * 1000 + 5000);
    try {
      let code, signal;
      try { [code, signal] = await once(child, 'close'); }
      catch { throw subprocessFailure('subprocess_start_failed'); }
      if (timedOut) throw subprocessFailure('subprocess_timeout', code, signal);
      if (length > 1024 * 1024) throw subprocessFailure('subprocess_output_limit', code, signal);
      if (code !== 0) throw subprocessFailure('subprocess_failed', code, signal);
      return stdout.trim();
    } finally { clearTimeout(timer); clearTimeout(hard); }
  }
  async function pinned(source, name, expected) {
    insist(isAbsolute(source) && (await stat(source)).isFile(), 'expected absolute staged file');
    const hash = createHash('sha256');
    await pipeline(createReadStream(source), new Transform({ transform(chunk, _encoding, done) {
      hash.update(chunk); done(null, chunk);
    } }), createWriteStream(join(temp, name), { flags: 'wx', mode: 0o600 }));
    insist(hash.digest('hex') === expected, 'staged input SHA-256 mismatch');
  }
  try {
    await pinned(inputs.PILOT_LLAMA_ARCHIVE, 'llama.tar.gz', PIN.llama);
    await pinned(inputs.PILOT_LLAMA_MODEL, 'model.gguf', PIN.weights);
    await pinned(inputs.PILOT_FOUNDRY_ARCHIVE, 'foundry.tar.gz', PIN.foundry);
    await pinned(inputs.PILOT_SOLC, 'solc', PIN.solc);
    await chmod(join(temp, 'solc'), 0o700);
    for (const name of ['llama', 'foundry', 'upstream']) await mkdir(join(temp, name));
    await run('tar', ['-xzf', join(temp, 'llama.tar.gz'), '-C', join(temp, 'llama')]);
    await run('tar', ['-xzf', join(temp, 'foundry.tar.gz'), '-C', join(temp, 'foundry')]);
    stage = 'committed-upstream';
    insist(isAbsolute(inputs.X402_EVM), 'expected absolute EVM source path');
    const root = await run('git', ['-C', inputs.X402_EVM, 'rev-parse', '--show-toplevel']);
    insist(inputs.X402_EVM === join(root, 'contracts/evm') && (await stat(join(root, '.git'))).isDirectory(),
      'expected full local x402 clone');
    insist(await run('git', ['-C', root, 'rev-parse', 'HEAD']) === PIN.x402, 'wrong x402 revision');
    const upstream = join(temp, 'upstream');
    await run('git', ['init', '-q', upstream]);
    for (const name of ['objects', 'refs']) await cp(join(root, '.git', name), join(upstream, '.git', name), { recursive: true });
    await cp(join(root, '.git/HEAD'), join(upstream, '.git/HEAD'));
    try { await access(join(root, '.git/packed-refs')); await cp(join(root, '.git/packed-refs'), join(upstream, '.git/packed-refs')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    async function archive(source, revision, target, paths = []) {
      const path = join(temp, 'source.tar');
      await run('git', ['-C', source, 'archive', '--format=tar', '--output=' + path, revision, ...paths]);
      await mkdir(target, { recursive: true });
      await run('tar', ['-xf', path, '-C', target]);
      await rm(path);
    }
    await archive(root, PIN.x402, upstream, ['contracts/evm']);
    for (const [name, revision] of Object.entries(DEPS)) {
      const path = 'contracts/evm/lib/' + name;
      insist((await run('git', ['-C', root, 'ls-tree', PIN.x402, path])).startsWith('160000 commit ' + revision + '\t'),
        'wrong EVM dependency pin');
      await archive(join(root, path), revision, join(upstream, path));
    }
    const git = await run('sh', ['-c', 'command -v git']);
    const guard = join(temp, 'offline-bin'), marker = join(temp, 'git-attempt');
    await mkdir(guard);
    const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
    await writeFile(join(guard, 'git'), '#!/bin/bash\nset -eu\nfor arg in "$@"; do\n' +
      'case "$arg" in clone|fetch|pull|push|ls-remote|update) : > ' + quote(marker) +
      '; exit 97;; esac\ndone\nexec ' + quote(git) + ' -c protocol.allow=never "$@"\n', { mode: 0o700 });
    env.PATH = guard + ':' + env.PATH;
    process.env = { ...env };
    stage = 'cpu-model-trade';
    const [bind] = await ports(1), port = bind.split(':')[1];
    const daemon = start(join(temp, 'llama/llama-b12994/llama-server'), [
      '-m', join(temp, 'model.gguf'), '--alias', MODEL, '--host', '127.0.0.1', '--port', port,
      '-c', '512', '-t', '2', '-ngl', '0', '--no-webui',
    ]);
    daemon.stdin.end(); daemon.stdout.resume(); daemon.stderr.resume();
    let daemonError = false; daemon.on('error', () => { daemonError = true; });
    await eventually(async () => {
      insist(!daemonError && daemon.pid && daemon.exitCode === null && !aborted, 'CPU daemon unavailable');
      try {
        const response = await exchange('http://' + bind, '/health', { timeout: 250 });
        const ready = response.statusCode === 200; response.destroy(); return ready;
      } catch { return false; }
    }, 'pinned CPU model', 260);
    let fixture;
    await withNodes(async n => {
      const offer = await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin))
        .find(ad => ad.publicKey === n.sellerID), 'CPU-model offer', 150);
      const job = makeJob(offer, loadKey(n.buyerKey), 4, { prompt: 'Once upon a time' });
      const chunks = [];
      const { receipt } = await requestJob(parsePeer(n.sellerPeer), offer, job, chunk => chunks.push(chunk));
      fixture = { schema, seller: n.sellerID, buyer: n.buyerID, verifiedAt: clock(), offer, job, chunks,
        receipt, receiptId: '0x' + envelopeID(receipt), mockedPriceAtoms: 3000,
        modelEvidence: { service: LLAMA_SERVICE, model: MODEL, execution: 'llama-cpp-loopback',
          runnerArchiveSha256: PIN.llama, weightsSha256: PIN.weights } };
    }, { sellerArgs: ['--llama-model', MODEL, '--llama-port', port] });
    const checked = verifyModelFixture(fixture);
    const rejectedMismatches = rejectionControls(fixture);
    stop(daemon);
    const input = join(temp, 'actual-model-fixture.json');
    await writeFile(input, JSON.stringify(fixture), { flag: 'wx', mode: 0o600 });
    stage = 'receipt-linked-anvil';
    const result = await run('bash', [join(repo, 'scripts/anvil-trade-smoke.sh')], { seconds: 210, extra: {
      X402_EVM: join(upstream, 'contracts/evm'), FORGE: join(temp, 'foundry/forge'),
      CAST: join(temp, 'foundry/cast'), ANVIL: join(temp, 'foundry/anvil'), SOLC: join(temp, 'solc'),
      SILKBROAD_FIXTURE_MODE: 'llama-cpu', SILKBROAD_SETTLEMENT_FIXTURE: input,
    } });
    try { await access(marker); throw subprocessFailure('blocked_dependency_operation'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    stage = 'linked-evidence-validation';
    const evidence = result.split('\n').filter(line => line.startsWith('LINKED_EVIDENCE '));
    insist(evidence.length === 1 && !/Cloning into |Installing now/.test(result), 'missing or unsafe linked evidence');
    const actual = JSON.parse(evidence[0].slice('LINKED_EVIDENCE '.length));
    insist(actual.receiptId === checked.receiptId.slice(2) && actual.approvedReceiptId === actual.receiptId &&
      actual.requestHash === checked.modelEvidence.requestHash && actual.outputHash === checked.modelEvidence.outputHash &&
      actual.service === LLAMA_SERVICE && actual.model === MODEL && actual.credits === 3 &&
      actual.mockAtoms === '3000' && actual.voucherCeiling === '3000' && actual.totalClaimed === '3000' &&
      actual.sellerReceived === '3000' && actual.buyerRecovered === '7000' && actual.contractRemaining === '0',
    'settlement did not consume this exact CPU-model receipt');
    stage = 'source-provenance';
    const provenance = await sourceProvenance(repo,
      args => run('git', ['-C', repo, ...args], { seconds: 5 }));
    insist(!aborted, 'interrupted');
    console.log(JSON.stringify({
      schema: 'silkbroad-llama-settlement-local/v1', result: 'PASS', scope: 'local-mock-token-only',
      source: { baseRevision: '727817dd9f3a8b1e824375ad794445254769a320',
        nodeVersion: process.version, ...provenance },
      inputs: { ...PIN, dependencies: DEPS, model: MODEL, service: LLAMA_SERVICE },
      expected: { credits: 3, mockAtoms: '3000', sellerReceived: '3000', buyerRecovered: '7000', contractRemaining: '0' },
      actual, rejectedMismatches, onChainReceiptVerification: false, releaseAuthorized: false,
    }, null, 2));
    return 0;
  } catch (error) {
    console.error(JSON.stringify(failureDiagnostic(stage, error)));
    return aborted ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    for (const child of children) stop(child);
    await Promise.all([...children].map(async child => {
      const closed = once(child, 'close').catch(() => {});
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 1500);
      try { await closed; } finally { clearTimeout(timer); }
    }));
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/llama-settlement-smoke.mjs --run | --self-test\n' +
      'Requires all five PILOT pinned inputs. Exit 0 linked local PASS; 2 missing inputs; 1 failure; 64 usage.'); return;
  }
  if (args.length === 1 && args[0] === '--self-test') { await selfTest(); return; }
  if (args.length === 1 && args[0] === '--verify-fixture') {
    const f = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, 65_536)));
    console.log(JSON.stringify(verifyModelFixture(f))); return;
  }
  if (args.length === 1 && args[0] === '--run-isolated') {
    process.exitCode = await closedLoop(); return;
  }
  if (args.length !== 1 || args[0] !== '--run') { console.error('Explicit --run required; see --help'); process.exitCode = 64; return; }
  const clean = { PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C' };
  for (const name of FILES) if (process.env[name]) clean[name] = process.env[name];
  const child = spawn(process.execPath, [self, '--run-isolated'], { cwd: repo, env: clean, stdio: 'inherit' });
  const forward = () => child.kill('SIGTERM');
  process.once('SIGINT', forward); process.once('SIGTERM', forward);
  try {
    const [code] = await once(child, 'close');
    process.exitCode = code ?? 130;
  } finally {
    process.removeListener('SIGINT', forward); process.removeListener('SIGTERM', forward);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error('FAIL: invalid local closed-loop invocation or fixture'); process.exitCode = 1; });
}
