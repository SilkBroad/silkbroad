import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicID, sign } from '../../src/protocol.mjs';

// All identities are ephemeral Ed25519 fixtures. No EVM key or RPC is needed.
const seller = generateKeyPairSync('ed25519').privateKey;
const channelId = 'a'.repeat(64);
const script = fileURLToPath(new URL('../../scripts/settlement-preview.mjs', import.meta.url));
const observed = {
  channelId, balance: '10000', totalClaimed: '0', sampledAt: 1000,
  chainTime: 1000, withdrawInitiatedAt: 0, withdrawDelay: 3600,
};
function purchase(n = '1', changes = {}) {
  const requestHash = n.repeat(64);
  return {
    now: 1000, observed: { ...observed },
    quote: { channelId, requestHash, seller: publicID(seller), expectedCredits: 3,
      amountAtoms: '3000', totalBudgetAtoms: '9000' },
    receipt: sign('receipt', { requestHash, outputHash: 'b'.repeat(64), seq: 1,
      simulatedCharged: 3, settlement: 'local-simulation-only' }, seller),
    ...changes,
  };
}
function run(args, input, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: 'pipe', timeout: 8000,
      env: { PATH: process.env.PATH, TMPDIR: dir },
    });
    let stdout = '', stderr = '';
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}
const approve = (db, input, dir) => run([script, 'approve', '--db', db], input, dir);
const labBinding = (changes = {}) => ({
  channelId, totalBudgetAtoms: '9000', assertFreshChannel: true, observed: { ...observed }, now: 1000, ...changes,
});
const bind = (db, data, dir) => run([script, 'bind-lab-channel', '--db', db], data, dir);
function accepted(result) {
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function refused(result, reason) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, '', 'a rejection must emit no approval');
  assert.match(result.stderr, reason);
}
async function withDir(action, { bound = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-readiness-'));
  const db = join(dir, 'buyer.db');
  try {
    if (bound) accepted(await bind(db, labBinding(), dir));
    await action(dir, db);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('CLI restart after durable commit but lost stdout replays without raising the ceiling', async () => {
  await withDir(async (dir, db) => {
    // Kill exactly when the real CLI tries to print its post-COMMIT result.
    const preload = 'process.stdout.write = () => { process.kill(process.pid, "SIGKILL"); return false; };';
    const lost = await run(['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      script, 'approve', '--db', db], purchase(), dir);
    assert.equal(lost.signal, 'SIGKILL');
    assert.equal(lost.stdout, '');
    const replay = accepted(await approve(db, purchase(), dir));
    assert.equal(replay.replay, true);
    assert.equal(replay.maxClaimableAmount, '3000');
    assert.equal((await stat(db)).mode & 0o777, 0o600);
    const next = accepted(await approve(db, purchase('2'), dir));
    assert.equal(next.maxClaimableAmount, '6000');
    assert.equal(next.replay, false);
  });
});

test('SQLite rolls back a process killed before COMMIT and the CLI can reopen the journal', async () => {
  await withDir(async (dir, db) => {
    accepted(await approve(db, purchase(), dir));
    const injection = `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE; UPDATE channel_limits SET cumulative = '9000'");
      process.stdout.write('uncommitted');
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['-e', injection, db], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH },
    });
    let errors = '';
    child.stderr.on('data', b => { errors += b; });
    const closed = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal }));
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    let reached = false;
    child.stdout.once('data', () => { reached = true; child.kill('SIGKILL'); });
    try { assert.equal((await closed).signal, 'SIGKILL'); }
    finally { clearTimeout(timeout); if (child.exitCode === null) child.kill('SIGKILL'); }
    assert.equal(reached, true, errors);
    assert.equal(accepted(await approve(db, purchase('2'), dir)).maxClaimableAmount, '6000');
  });
});

test('unsafe observations and mismatched receipts emit no new approval and leave no reservation', async () => {
  await withDir(async (dir, db) => {
    for (const [changes, reason] of [
      [{ observed: { ...observed, totalClaimed: '1' } }, /durable authorization/],
      [{ now: 1016 }, /refresh/],
      [{ observed: { ...observed, withdrawInitiatedAt: 999 } }, /during a withdrawal/],
      [{ observed: { ...observed, channelId: 'c'.repeat(64) } }, /wrong observed channel/],
      [{ observed: { ...observed, balance: '2999' } }, /budget or escrow/],
      [{ observed: { ...observed, sampledAt: 1001 } }, /sample time/],
      [{ receipt: purchase('2').receipt }, /approved job or price/],
    ]) refused(await approve(db, purchase('1', changes), dir), reason);
    assert.equal(accepted(await approve(db, purchase(), dir)).maxClaimableAmount, '3000');
    refused(await approve(db, purchase('2', {
      observed: { ...observed, totalClaimed: '3001' },
    }), dir), /durable authorization/);
    assert.equal(accepted(await approve(db, purchase('2'), dir)).maxClaimableAmount, '6000');
  });
});

test('a stored replay under stale withdrawal state reports only its old ceiling', async () => {
  await withDir(async (dir, db) => {
    accepted(await approve(db, purchase(), dir));
    const unsafe = { ...observed, withdrawInitiatedAt: 999 };
    const replay = accepted(await approve(db, purchase('1', { now: 1016, observed: unsafe }), dir));
    assert.equal(replay.replay, true);
    assert.equal(replay.maxClaimableAmount, '3000');
    refused(await approve(db, purchase('2', { now: 1016, observed: unsafe }), dir), /refresh/);
    assert.equal(accepted(await approve(db, purchase('2'), dir)).maxClaimableAmount, '6000');
  });
});

test('corrupt journals fail closed through the CLI without replacing their bytes', async () => {
  await withDir(async (dir, db) => {
    const bytes = Buffer.from('corrupt journal fixture');
    await writeFile(db, bytes);
    refused(await approve(db, purchase(), dir), /database|file/i);
    assert.deepEqual(await readFile(db), bytes);
  });
});

test('an empty replacement journal cannot resume an old unclaimed channel; the original restarts safely', async () => {
  await withDir(async (dir, db) => {
    assert.equal(accepted(await approve(db, purchase(), dir)).maxClaimableAmount, '3000');
    const replacement = join(dir, 'replacement.db');
    // The observation still says totalClaimed == 0. Neither a replay nor a new
    // request may infer freshness from it, including after repeated restarts.
    for (const n of ['1', '2', '2']) {
      refused(await approve(replacement, purchase(n), dir), /uninitialized channel/);
    }
    assert.equal(accepted(await approve(db, purchase(), dir)).replay, true);
    assert.equal(accepted(await approve(db, purchase('2'), dir)).maxClaimableAmount, '6000');
    const freshId = 'c'.repeat(64), freshView = { ...observed, channelId: freshId };
    accepted(await bind(replacement, labBinding({ channelId: freshId, observed: freshView }), dir));
    const fresh = purchase('3', { observed: freshView });
    fresh.quote.channelId = freshId;
    assert.equal(accepted(await approve(replacement, fresh, dir)).maxClaimableAmount, '3000');
    refused(await approve(replacement, purchase('4'), dir), /uninitialized channel/);
  });
});

test('lab binding requires an explicit assertion and a fresh, backed observation before any approval', async () => {
  await withDir(async (dir, db) => {
    refused(await approve(db, purchase(), dir), /uninitialized channel/);
    for (const [changes, reason] of [
      [{ assertFreshChannel: false }, /explicit fresh-channel lab assertion/],
      [{ assertFreshChannel: 'true' }, /explicit fresh-channel lab assertion/],
      [{ totalBudgetAtoms: '0' }, /positive/],
      [{ totalBudgetAtoms: '10001' }, /exceeds observed escrow/],
      [{ totalBudgetAtoms: '9e3' }, /decimal uint128/],
      [{ observed: { ...observed, totalClaimed: '1' } }, /previously claimed/],
      [{ observed: { ...observed, withdrawInitiatedAt: 999 } }, /during a withdrawal/],
      [{ now: 1016 }, /refresh/],
      [{ observed: { ...observed, sampledAt: 1001 } }, /sample time/],
      [{ observed: { ...observed, channelId: 'c'.repeat(64) } }, /wrong observed channel/],
    ]) refused(await bind(db, labBinding(changes), dir), reason);
    const missing = labBinding(); delete missing.assertFreshChannel;
    refused(await bind(db, missing, dir), /fields/);
    refused(await approve(db, purchase(), dir), /uninitialized channel/);
    assert.deepEqual(accepted(await bind(db, labBinding(), dir)), {
      channelId, totalBudgetAtoms: '9000', binding: 'lab-assertion-only',
    });
    assert.equal((await stat(db)).mode & 0o777, 0o600);
    assert.equal(accepted(await approve(db, purchase(), dir)).maxClaimableAmount, '3000');
  }, { bound: false });
});

test('one-time lab bindings serialize and cannot reset a ceiling or change the bound budget', async () => {
  await withDir(async (dir, db) => {
    const attempts = await Promise.all([bind(db, labBinding(), dir), bind(db, labBinding(), dir)]);
    assert.equal(attempts.filter(r => r.code === 0).length, 1);
    refused(attempts.find(r => r.code !== 0), /already bound/);
    const mismatch = purchase(); mismatch.quote.totalBudgetAtoms = '10000';
    refused(await approve(db, mismatch, dir), /different budget/);
    assert.equal(accepted(await approve(db, purchase(), dir)).maxClaimableAmount, '3000');
    refused(await bind(db, labBinding(), dir), /already bound/);
    refused(await bind(db, labBinding({ totalBudgetAtoms: '10000' }), dir), /already bound/);
    assert.equal(accepted(await approve(db, purchase('2'), dir)).maxClaimableAmount, '6000');
  }, { bound: false });
});

test('legacy channel history is never silently adopted or overwritten by lab binding', async () => {
  await withDir(async (dir, db) => {
    // Open once to create schema, then model a pre-binding journal's history.
    refused(await approve(db, purchase(), dir), /uninitialized channel/);
    const legacy = new DatabaseSync(db);
    try { legacy.prepare('INSERT INTO channel_limits VALUES (?, ?, ?)').run(channelId, '3000', '9000'); }
    finally { legacy.close(); }
    refused(await approve(db, purchase('2'), dir), /uninitialized channel/);
    refused(await bind(db, labBinding(), dir), /existing channel history/);
    refused(await approve(db, purchase('2'), dir), /uninitialized channel/);
    const check = new DatabaseSync(db);
    try {
      assert.equal(check.prepare('SELECT cumulative FROM channel_limits WHERE channel = ?').get(channelId).cumulative, '3000');
      assert.equal(check.prepare('SELECT count(*) AS n FROM lab_channel_bindings').get().n, 0);
    } finally { check.close(); }
  }, { bound: false });
});
