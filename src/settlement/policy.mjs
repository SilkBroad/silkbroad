import { digest, insist, integer, keys } from '../protocol.mjs';

const UINT128_MAX = (1n << 128n) - 1n;

export function atoms(value) {
  insist(typeof value === 'string' && /^(?:0|[1-9][0-9]{0,38})$/.test(value), 'expected decimal uint128 atoms');
  const result = BigInt(value);
  insist(result <= UINT128_MAX, 'atom count exceeds uint128');
  return result;
}

export function channelObservation(view, channelId, now, maxAge) {
  keys(view, 'channelId', 'balance', 'totalClaimed', 'sampledAt', 'chainTime', 'withdrawInitiatedAt', 'withdrawDelay');
  digest(channelId, 'channel ID');
  insist(view.channelId === channelId, 'wrong observed channel');
  const balance = atoms(view.balance), claimed = atoms(view.totalClaimed);
  insist(claimed <= balance, 'observed claim exceeds balance');
  integer(now, 1, Number.MAX_SAFE_INTEGER, 'local time');
  integer(maxAge, 1, 300, 'max observation age');
  integer(view.sampledAt, 1, now, 'sample time');
  integer(view.chainTime, 1, Number.MAX_SAFE_INTEGER - 2_592_000, 'chain time');
  integer(view.withdrawDelay, 1, 2_592_000, 'withdraw delay');
  integer(view.withdrawInitiatedAt, 0, view.chainTime, 'withdrawal start time');
  const deadline = view.withdrawInitiatedAt === 0 ? null : view.withdrawInitiatedAt + view.withdrawDelay;
  // Age the chain timestamp conservatively while operating on a cached snapshot.
  const age = now - view.sampledAt;
  return { balance, claimed, deadline, age, stale: age > maxAge, estimate: view.chainTime + age };
}

export function assessClaim({ channelId, voucherCeiling, observed, now, maxAge = 15, safety = 60 }) {
  const ceiling = atoms(voucherCeiling);
  integer(safety, 1, 86_400, 'claim safety margin');
  const view = channelObservation(observed, channelId, now, maxAge);
  const base = { deadline: view.deadline };
  if (view.stale) return { ...base, action: 'refresh-snapshot' };
  if (ceiling <= view.claimed) return { ...base, action: 'already-claimed' };
  if (ceiling > view.balance) return { ...base, action: 'insufficient-backing' };
  const critical = view.deadline !== null && view.estimate + safety >= view.deadline;
  return {
    ...base,
    action: critical ? 'claim-critical' : 'claim-now',
    projectedCumulative: ceiling.toString(),
  };
}
