import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AgentHistory } from '../src/agent-history.mjs';

const invoke = promisify(execFile);
const entry = fileURLToPath(new URL('../scripts/agent-status.mjs', import.meta.url));
const guard = 'data:text/javascript,' + encodeURIComponent(`
  import net from 'node:net';
  import dns from 'node:dns';
  const denied = () => { throw new Error('network forbidden in status reader'); };
  net.Socket.prototype.connect = denied;
  dns.lookup = denied;
  globalThis.fetch = denied;
`);
const base = { version: 1, mode: 'local-simulation-only' };
const empty = () => ({
  version: 1, attempts: 0, completed: 0, confirmedSimulatedSpend: 0, receiptDigests: [], inFlight: null,
});

async function run(...args) {
  let result;
  try {
    result = { ...await invoke(process.execPath, ['--trace-warnings', '--import', guard, entry, ...args], { timeout: 5000 }), code: 0 };
  } catch (error) {
    assert.equal(typeof error.code, 'number', error.message);
    result = error;
  }
  assert.equal(result.stderr, '');
  const lines = result.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const value = JSON.parse(lines[0]);
  assert.ok(!result.stdout.includes('receiptDigests'));
  return { code: result.code, value, stdout: result.stdout };
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'private-agent-status-'));
  const file = join(dir, 'private-audit.sqlite');
  t.after(async () => {
    await chmod(dir, 0o700);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, file };
}

function seed(file, state) {
  new AgentHistory(file, { create: true }).close();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA ignore_check_constraints = ON;');
    db.prepare('UPDATE agent_audit SET state = ? WHERE id = 1')
      .run(typeof state === 'string' ? state : JSON.stringify(state));
  } finally { db.close(); }
}

async function snapshot(dir) {
  const names = (await readdir(dir)).sort();
  return Promise.all(names.map(async name => [name, (await readFile(join(dir, name))).toString('base64')]));
}

function redacted(result, file, secrets = []) {
  for (const secret of [file, ...secrets]) assert.equal(result.stdout.includes(secret), false);
}

test('ready status uses read-only storage, redacts digests, and leaves bytes and directory contents unchanged', async t => {
  const w = await workspace(t);
  const state = { ...empty(), attempts: 2, completed: 2, confirmedSimulatedSpend: 6,
    receiptDigests: ['a'.repeat(64), 'b'.repeat(64)] };
  seed(w.file, state);
  await chmod(w.file, 0o400);
  await chmod(w.dir, 0o500);
  const before = await snapshot(w.dir), modified = (await stat(w.file)).mtimeMs;
  const result = await run('--history', w.file);
  assert.equal(result.code, 0);
  assert.deepEqual(result.value, { ...base, status: 'ready', attempts: 2, completed: 2,
    confirmedSimulatedSpend: 6, uncertainJobs: 0, uncertainCap: 0 });
  redacted(result, w.file, state.receiptDigests);
  assert.deepEqual(await snapshot(w.dir), before);
  assert.equal((await stat(w.file)).mtimeMs, modified);
  assert.equal((await stat(w.file)).mode & 0o777, 0o400);
});

test('unknown completion including a zero cap remains unknown without clearing or changing the journal', async t => {
  const w = await workspace(t);
  seed(w.file, { ...empty(), attempts: 1, inFlight: { cap: 0 } });
  await chmod(w.file, 0o400);
  await chmod(w.dir, 0o500);
  const before = await snapshot(w.dir);
  for (let i = 0; i < 2; i++) {
    const result = await run('--history', w.file);
    assert.equal(result.code, 2);
    assert.deepEqual(result.value, { ...base, status: 'unknown-completion', attempts: 1, completed: 0,
      confirmedSimulatedSpend: 0, uncertainJobs: 1, uncertainCap: 0 });
    redacted(result, w.file);
    assert.deepEqual(await snapshot(w.dir), before);
  }
});

test('invalid or unsupported state fails closed with redacted output and unchanged bytes', async t => {
  const secret = 'PRIVATE_PROMPT_AND_KEY_do_not_emit';
  const cases = [
    ['invalid-json', '{"prompt":"' + secret + '"'],
    ['private-fields', { ...empty(), prompt: secret, key: secret, path: '/private/' + secret }],
    ['unsupported-version', { ...empty(), version: 2 }],
    ['overflow', { ...empty(), attempts: 65, completed: 65, receiptDigests: [] }],
    ['duplicate-digests', { ...empty(), attempts: 2, completed: 2, receiptDigests: ['a'.repeat(64), 'a'.repeat(64)] }],
    ['inconsistent-marker', { ...empty(), inFlight: { cap: 3 } }],
    ['oversized', JSON.stringify({ ...empty(), prompt: secret + 'x'.repeat(8192) })],
  ];
  for (const [name, state] of cases) {
    await t.test(name, async t => {
      const w = await workspace(t);
      seed(w.file, state);
      const before = await snapshot(w.dir);
      const result = await run('--history', w.file);
      assert.equal(result.code, 4);
      assert.deepEqual(result.value, { ...base, status: 'corrupt' });
      redacted(result, w.file, [secret, '/private/' + secret]);
      assert.deepEqual(await snapshot(w.dir), before);
    });
  }
});

test('missing history is distinguished and never initialized', async t => {
  const w = await workspace(t);
  for (let i = 0; i < 2; i++) {
    const result = await run('--history', w.file);
    assert.equal(result.code, 3);
    assert.deepEqual(result.value, { ...base, status: 'missing' });
    redacted(result, w.file);
    assert.deepEqual(await readdir(w.dir), []);
  }
  await writeFile(w.file, 'PRIVATE_KEY not a SQLite database');
  const before = await snapshot(w.dir);
  const corrupt = await run('--history', w.file);
  assert.equal(corrupt.code, 4);
  assert.deepEqual(corrupt.value, { ...base, status: 'corrupt' });
  redacted(corrupt, w.file, ['PRIVATE_KEY']);
  assert.deepEqual(await snapshot(w.dir), before);
});

test('a full valid history is never reported ready for another attempt', async t => {
  const w = await workspace(t);
  seed(w.file, { ...empty(), attempts: 64, completed: 64,
    receiptDigests: Array.from({ length: 64 }, (_, i) => i.toString(16).padStart(64, '0')) });
  const before = await snapshot(w.dir);
  const result = await run('--history', w.file);
  assert.equal(result.code, 6);
  assert.deepEqual(result.value, { ...base, status: 'history-full', attempts: 64, completed: 64,
    confirmedSimulatedSpend: 0, uncertainJobs: 0, uncertainCap: 0 });
  assert.deepEqual(await snapshot(w.dir), before);
});

test('journal sidecars, WAL format and locked storage are unavailable without repair or mutation', async t => {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    await t.test(suffix, async t => {
      const w = await workspace(t);
      seed(w.file, empty());
      await writeFile(w.file + suffix, 'PRIVATE_SIDECAR');
      const before = await snapshot(w.dir);
      const result = await run('--history', w.file);
      assert.equal(result.code, 5);
      assert.deepEqual(result.value, { ...base, status: 'unavailable' });
      redacted(result, w.file, ['PRIVATE_SIDECAR']);
      assert.deepEqual(await snapshot(w.dir), before);
    });
  }
  await t.test('WAL-header', async t => {
    const w = await workspace(t);
    seed(w.file, empty());
    const db = new DatabaseSync(w.file);
    db.exec('PRAGMA journal_mode = WAL;');
    db.close();
    const before = await snapshot(w.dir);
    const result = await run('--history', w.file);
    assert.equal(result.code, 5);
    assert.deepEqual(result.value, { ...base, status: 'unavailable' });
    assert.deepEqual(await snapshot(w.dir), before);
  });
  await t.test('exclusive-lock', async t => {
    const w = await workspace(t);
    seed(w.file, empty());
    const before = await snapshot(w.dir);
    const db = new DatabaseSync(w.file);
    db.exec('BEGIN EXCLUSIVE;');
    try {
      // Closing a separate descriptor in this process can release POSIX SQLite
      // locks. Take byte snapshots outside the lock-holding interval.
      const result = await run('--history', w.file);
      assert.equal(result.code, 5);
      assert.deepEqual(result.value, { ...base, status: 'unavailable' });
    } finally { db.exec('ROLLBACK'); db.close(); }
    assert.deepEqual(await snapshot(w.dir), before);
  });
});

test('argument errors return a fixed machine result without echoing paths or input', async () => {
  for (const args of [[], ['--history'], ['--unknown', '/private/SECRET_KEY_PATH'], ['--history', 'a', 'SECRET_PROMPT']]) {
    const result = await run(...args);
    assert.equal(result.code, 64);
    assert.deepEqual(result.value, { ...base, status: 'invalid-arguments' });
    redacted(result, '/private/SECRET_KEY_PATH', ['SECRET_PROMPT']);
  }
});

test('a closed output pipe never renders an error stack or filesystem path', async t => {
  const w = await workspace(t);
  seed(w.file, empty());
  const child = spawn(process.execPath, ['--trace-warnings', '--import', guard, entry, '--history', w.file],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const closed = once(child, 'close');
  child.stdout.destroy();
  const [code] = await closed;
  assert.equal(code, 5);
  assert.equal(stderr, '');
});
