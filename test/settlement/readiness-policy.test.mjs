import test from 'node:test';
import assert from 'node:assert/strict';
import { assessClaim, atoms } from '../../src/settlement/policy.mjs';

const channelId = 'a'.repeat(64);
const base = {
  channelId, balance: '10000', totalClaimed: '0', sampledAt: 1000,
  chainTime: 1000, withdrawInitiatedAt: 500, withdrawDelay: 570,
};
const plan = (observed = base, options = {}) => assessClaim({
  channelId, voucherCeiling: '3000', observed, now: 1000, ...options,
});

test('claim urgency changes at the exact safety boundary and ages cached chain time', () => {
  assert.equal(plan({ ...base, chainTime: 1009 }).action, 'claim-now'); // 61 seconds left
  assert.equal(plan({ ...base, chainTime: 1010 }).action, 'claim-critical'); // 60 seconds
  assert.equal(plan(base, { now: 1009 }).action, 'claim-now');
  assert.equal(plan(base, { now: 1010 }).action, 'claim-critical');
  assert.equal(plan({ ...base, chainTime: 1069 }).action, 'claim-critical');
  assert.equal(plan({ ...base, chainTime: 1070 }).action, 'claim-critical');
  assert.equal(plan({ ...base, chainTime: 1071 }).action, 'claim-critical');
  // A backed voucher past the deadline is a race alert, not guaranteed payment.
  assert.equal(plan({ ...base, withdrawInitiatedAt: 0 }).action, 'claim-now');
});

test('stale or missing backing cannot be mistaken for a safe urgent claim', () => {
  assert.equal(plan(base, { now: 1015 }).action, 'claim-critical');
  assert.deepEqual(plan(base, { now: 1016 }), { deadline: 1070, action: 'refresh-snapshot' });
  assert.equal(plan({ ...base, balance: '2999', chainTime: 1071 }).action, 'insufficient-backing');
  assert.equal(plan({ ...base, totalClaimed: '3000' }).action, 'already-claimed');
  assert.equal(plan({ ...base, totalClaimed: '3000' }, { now: 1016 }).action, 'refresh-snapshot');
});

test('unknown, malformed and impossible observations fail instead of producing a claim plan', () => {
  for (const observed of [
    undefined, null, {}, { ...base, channelId: 'b'.repeat(64) },
    { ...base, totalClaimed: '10001' }, { ...base, balance: 10000 },
    { ...base, sampledAt: 1001 }, { ...base, withdrawInitiatedAt: 1001 },
    { ...base, chainTime: 0 }, { ...base, withdrawDelay: 0 },
    { ...base, extra: 'unknown' },
  ]) assert.throws(() => plan(observed === undefined ? {} : observed));
  for (const options of [{ maxAge: 0 }, { maxAge: 301 }, { safety: 0 }, { safety: 86401 }]) {
    assert.throws(() => plan(base, options));
  }
});

test('atomic quantities retain uint128 precision and reject ambiguous encodings', () => {
  const max = '340282366920938463463374607431768211455';
  assert.equal(atoms(max), (1n << 128n) - 1n);
  assert.equal(atoms('9007199254740993'), 9007199254740993n);
  for (const bad of [3000, 3.5, '-1', '+1', '01', '1e3', ' 1', '1.0',
    '340282366920938463463374607431768211456']) assert.throws(() => atoms(bad));
  const view = { ...base, balance: max, totalClaimed: '9007199254740992', withdrawInitiatedAt: 0 };
  assert.equal(plan(view, { voucherCeiling: '9007199254740993' }).projectedCumulative, '9007199254740993');
});
