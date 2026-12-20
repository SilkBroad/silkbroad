import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessClaim, atoms } from '../src/settlement/policy.mjs';
import { publicID, sign } from '../src/protocol.mjs';

const channelId = 'a'.repeat(64);
const seller = generateKeyPairSync('ed25519').privateKey;
const base = {
  channelId, balance: '10000', totalClaimed: '0', sampledAt: 1_000,
  chainTime: 1_000, withdrawInitiatedAt: 0, withdrawDelay: 3600,
};
const script = fileURLToPath(new URL('../scripts/settlement-preview.mjs', import.meta.url));
function payload(n, { view = base, ...overrides } = {}) {
  const requestHash = n.repeat(64);
  return {
    quote: {
      channelId, requestHash, seller: publicID(seller), expectedCredits: 3,
      amountAtoms: '3000', totalBudgetAtoms: '8000', ...overrides,
    },
    receipt: sign('receipt', {
      requestHash, outputHash: 'b'.repeat(64), seq: 1, simulatedCharged: 3,
      settlement: 'local-simulation-only',
    }, seller),
    observed: view, now: 1000,
  };
}
function approve(db, data, command = 'approve') {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script, command, '--db', db], { timeout: 7000, stdio: 'pipe' });
    p.on('error', reject);
    p.stdin.on('error', reject);
    let output = '', error = '';
    p.stdout.on('data', b => output += b);
    p.stderr.on('data', b => error += b);
    p.on('close', status => {
      if (status !== 0) return reject(new Error(error));
      try { resolve(JSON.parse(output)); } catch (err) { reject(err); }
    });
    p.stdin.end(JSON.stringify(data));
  });
}
test('claim policy distinguishes already claimed, stale, insufficient backing and a live withdrawal window', () => {
  const view = (observed, advance = 0) => assessClaim({ channelId, observed, voucherCeiling: '3000', now: 1_000 + advance });
  assert.equal(view(base).action, 'claim-now');
  assert.equal(view(base, 16).action, 'refresh-snapshot');
  assert.equal(view({ ...base, totalClaimed: '3000' }).action, 'already-claimed');
  assert.equal(view({ ...base, balance: '2999' }).action, 'insufficient-backing');
  const withdrawing = { ...base, chainTime: 1000, withdrawInitiatedAt: 500, withdrawDelay: 570 };
  assert.equal(view(withdrawing).action, 'claim-now');
  assert.deepEqual(view(withdrawing, 12), { deadline: 1070, action: 'claim-critical', projectedCumulative: '3000' });
  assert.equal(view({ ...withdrawing, chainTime: 1100 }).action, 'claim-critical');
  assert.throws(() => view({ ...base, channelId: 'c'.repeat(64) }), /wrong observed channel/);
  assert.throws(() => atoms('340282366920938463463374607431768211456'), /uint128/);
});
test('independent preview processes serialize, persist and cap exact approvals; duplicates do not add spend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-journal-'));
  try {
    const db = join(dir, 'buyer.db');
    const a = payload('1'), b = payload('2');
    await approve(db, { channelId, totalBudgetAtoms: '8000', assertFreshChannel: true, observed: base, now: 1000 }, 'bind-lab-channel');
    const first = await approve(db, a);
    assert.equal(first.maxClaimableAmount, '3000');
    assert.equal(first.replay, false);
    const [x, y] = await Promise.all([approve(db, b), approve(db, b)]);
    assert.deepEqual([x.maxClaimableAmount, y.maxClaimableAmount], ['6000', '6000']);
    assert.equal([x, y].filter(v => v.replay).length, 1);
    assert.equal((await approve(db, a)).replay, true);
    await assert.rejects(approve(db, payload('3')), /exceeds budget or escrow/);
    await assert.rejects(approve(db, payload('3', { totalBudgetAtoms: '10000' })), /different budget/);
    await assert.rejects(approve(db, payload('1', { amountAtoms: '1' })), /different receipt, quote or channel/);
    await assert.rejects(approve(db, payload('3', { expectedCredits: 2 })), /approved job or price/);
    await assert.rejects(approve(db, payload('3', { view: { ...base, withdrawInitiatedAt: 990 } })), /during a withdrawal/);
    await assert.rejects(approve(db, payload('3', { view: { ...base, totalClaimed: '7000' } })), /durable authorization/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
