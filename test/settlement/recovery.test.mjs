// Acceptance tests plus an explicit --lab-worker entry point for the private Anvil fixture.
// Never use this helper as a production signer.
import { execFile } from 'node:child_process';
import { open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { canonical, clock, decode, digest, insist, integer, keys, loopback, sha256 } from '../../src/protocol.mjs';
import { exchange, readBytes } from '../../src/transport.mjs';
import { readAnvilChannel } from '../../src/settlement/anvil.mjs';
import { assessClaim, atoms } from '../../src/settlement/policy.mjs';

const invoke = promisify(execFile);
const tupleType = '(address,address,address,address,address,uint40,bytes32)';
const address = value => {
  insist(typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value), 'invalid lab address');
  return value;
};
const word = value => address(value).slice(2).padStart(64, '0');
const tuple = c => '(' + [c.payer, c.payerAuthorizer, c.receiver, c.receiverAuthorizer,
  c.token, c.withdrawDelay, '0x' + c.salt].join(',') + ')';

export function validateBundle(bundle) {
  keys(bundle, 'version', 'snapshot', 'approval', 'signature');
  insist(bundle.version === 1, 'unsupported retained lab bundle');
  const s = bundle.snapshot, a = bundle.approval;
  keys(s, 'origin', 'contract', 'runtimeSha256', 'channelId', 'config');
  insist(loopback(s.origin).startsWith('http://'), 'requires plain HTTP loopback Anvil');
  address(s.contract); digest(s.runtimeSha256, 'runtime hash'); digest(s.channelId, 'channel ID');
  keys(s.config, 'payer', 'payerAuthorizer', 'receiver', 'receiverAuthorizer', 'token', 'withdrawDelay', 'salt');
  for (const name of ['payer', 'payerAuthorizer', 'receiver', 'receiverAuthorizer', 'token']) address(s.config[name]);
  digest(s.config.salt, 'salt');
  integer(s.config.withdrawDelay, 900, 2592000, 'lab withdrawal delay');
  insist(s.config.receiver === s.config.receiverAuthorizer && s.config.payer !== s.config.receiver,
    'requires distinct buyer and direct seller fixture accounts');
  keys(a, 'channelId', 'receiptId', 'maxClaimableAmount', 'replay');
  digest(a.receiptId, 'retained receipt ID');
  insist(a.channelId === s.channelId && a.replay === false && atoms(a.maxClaimableAmount) === 3000n,
    'requires the previously approved 3000-unit mock voucher');
  insist(typeof bundle.signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(bundle.signature),
    'invalid retained voucher signature');
  return bundle;
}

async function readRPC(origin, method, params = []) {
  insist(['eth_getBlockByNumber', 'eth_call'].includes(method), 'unsupported recovery read');
  const response = await exchange(origin, '/', {
    method: 'POST', payload: { jsonrpc: '2.0', id: 1, method, params }, timeout: 4500,
  });
  try {
    insist(response.statusCode === 200, 'local recovery RPC status');
    const row = JSON.parse((await readBytes(response, 128 * 1024)).toString('utf8'));
    insist(row?.jsonrpc === '2.0' && row.id === 1 && Object.hasOwn(row, 'result') &&
      !Object.hasOwn(row, 'error'), 'local recovery RPC rejected read');
    return row.result;
  } finally { response.destroy(); }
}

// Final accounting reads share one canonical block; no latest-per-call mixing.
export async function readRecoveryState(bundle) {
  validateBundle(bundle);
  const s = bundle.snapshot, c = s.config;
  await readAnvilChannel(s); // Validate local chain, Anvil, code and full channel configuration first.
  const tip = await readRPC(s.origin, 'eth_getBlockByNumber', ['latest', false]);
  insist(/^0x[0-9a-f]{64}$/.test(tip?.hash) && /^0x[0-9a-f]+$/.test(tip.number), 'invalid recovery block');
  const block = { blockHash: tip.hash, requireCanonical: true };
  const call = async (to, data, count) => {
    const raw = await readRPC(s.origin, 'eth_call', [{ to, data }, block]);
    insist(typeof raw === 'string' && /^0x[0-9a-f]+$/.test(raw) && raw.length === 2 + count * 64,
      'invalid recovery ABI state');
    return raw.slice(2).match(/.{64}/g).map(v => BigInt('0x' + v).toString());
  };
  const [channel, pending, receiver, buyer, seller, escrow] = await Promise.all([
    call(s.contract, '0x7a7ebd7b' + s.channelId, 2),
    call(s.contract, '0xb7f06ebe' + s.channelId, 2),
    call(s.contract, '0x21ff6389' + word(c.receiver) + word(c.token), 2),
    call(c.token, '0x70a08231' + word(c.payer), 1),
    call(c.token, '0x70a08231' + word(c.receiver), 1),
    call(c.token, '0x70a08231' + word(s.contract), 1),
  ]);
  const canonicalTip = await readRPC(s.origin, 'eth_getBlockByNumber', [tip.number, false]);
  insist(canonicalTip?.hash === tip.hash, 'recovery accounting block is no longer canonical');
  return {
    blockHash: tip.hash, blockNumber: tip.number, channelBalance: channel[0], totalClaimed: channel[1],
    pendingWithdrawal: pending[0], withdrawInitiatedAt: pending[1],
    receiverClaimed: receiver[0], receiverSettled: receiver[1],
    buyerBalance: buyer[0], sellerBalance: seller[0], escrowBalance: escrow[0],
  };
}

async function submit(bundle, operation) {
  const s = bundle.snapshot, c = s.config, ceiling = bundle.approval.maxClaimableAmount;
  insist(operation === 'claim' || operation === 'settle', 'unsupported seller operation');
  const args = operation === 'claim' ?
    ['claim(((' + tupleType + ',uint128),bytes,uint128)[])',
      '[((' + tuple(c) + ',' + ceiling + '),' + bundle.signature + ',' + ceiling + ')]'] :
    ['settle(address,address)', c.receiver, c.token];
  insist(process.env.CAST && resolve(process.env.CAST) === process.env.CAST, 'set absolute verified CAST path');
  let stdout;
  try {
    ({ stdout } = await invoke(process.env.CAST, [
      'send', '--rpc-url', s.origin, '--unlocked', '--from', c.receiver,
      '--confirmations', '1', '--json', s.contract, ...args,
    ], { timeout: 15000, maxBuffer: 128 * 1024, env: { PATH: process.env.PATH, RAYON_NUM_THREADS: '2' } }));
  } catch { throw new Error('local seller ' + operation + ' failed; outcome must be reconciled before retry'); }
  const receipt = JSON.parse(stdout);
  insist(receipt.status === '0x1' && /^0x[0-9a-f]{64}$/.test(receipt.transactionHash) &&
    /^0x[0-9a-f]{64}$/.test(receipt.blockHash) && /^0x[0-9a-f]+$/.test(receipt.blockNumber),
    'seller transaction was not confirmed successful');
  const block = await readRPC(s.origin, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
  insist(block?.hash === receipt.blockHash, 'seller transaction block is no longer canonical');
  return { operation, transactionHash: receipt.transactionHash, blockHash: receipt.blockHash, blockNumber: receipt.blockNumber };
}

export async function recoverRetained(bundle, {
  observe = readAnvilChannel, transact = submit, accounting = readRecoveryState, time = clock,
} = {}) {
  validateBundle(bundle);
  const observed = await observe(bundle.snapshot);
  const plan = assessClaim({ channelId: bundle.snapshot.channelId,
    voucherCeiling: bundle.approval.maxClaimableAmount, observed, now: time() });
  if (plan.action === 'insufficient-backing') {
    return { outcome: 'lost-backing', action: plan.action, submitted: [], state: await accounting(bundle) };
  }
  insist(['claim-now', 'claim-critical', 'already-claimed'].includes(plan.action),
    'refresh unsafe observation before seller recovery');
  const submitted = [];
  if (plan.action !== 'already-claimed') submitted.push(await transact(bundle, 'claim'));
  submitted.push(await transact(bundle, 'settle'));
  const state = await accounting(bundle);
  const ceiling = bundle.approval.maxClaimableAmount;
  insist(state.totalClaimed === ceiling && state.receiverClaimed === ceiling &&
    state.receiverSettled === ceiling && state.sellerBalance === ceiling, 'mock claim/settlement accounting mismatch');
  return { outcome: plan.action === 'already-claimed' ? 'already-claimed-and-settled' : 'claimed-and-settled',
    action: plan.action, submitted, state };
}

async function load(path) {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(8193);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    return validateBundle(decode(bytes.subarray(0, size), 8192));
  } finally { await file.close(); }
}
async function main() {
  const [command, source, destination, ...extra] = process.argv.slice(3);
  insist(extra.length === 0 && source && ['retain', 'recover', 'state'].includes(command) &&
    (command === 'retain' ? !!destination : destination === undefined), 'expected retain SOURCE DEST, recover FILE or state FILE');
  const bundle = await load(source);
  let result;
  if (command === 'retain') {
    const bytes = Buffer.from(canonical(bundle));
    const file = await open(destination, 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    const directory = await open(dirname(resolve(destination)), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    result = { outcome: 'retained', voucherSha256: sha256(bytes) };
  } else if (command === 'state') result = { state: await readRecoveryState(bundle) };
  else result = await recoverRetained(bundle);
  console.log(canonical({ ...result, pid: process.pid }));
  if (result.outcome === 'lost-backing') process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && process.argv[2] === '--lab-worker') {
  main().catch(() => { console.error('local retained-voucher recovery failed; reconcile the lab state'); process.exitCode = 1; });

} else {
  const { default: test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  const { mkdtemp, rm, stat, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const addr = n => '0x' + n.repeat(40);
  const fixture = () => ({
    version: 1,
    snapshot: { origin: 'http://127.0.0.1:1', contract: addr('a'), runtimeSha256: 'b'.repeat(64),
      channelId: 'c'.repeat(64), config: { payer: addr('d'), payerAuthorizer: addr('0'),
        receiver: addr('e'), receiverAuthorizer: addr('e'), token: addr('f'),
        withdrawDelay: 3600, salt: '1'.repeat(64) } },
    approval: { channelId: 'c'.repeat(64), receiptId: '2'.repeat(64), maxClaimableAmount: '3000', replay: false },
    signature: '0x' + '11'.repeat(65), // Format-only fixture; never submitted to an EVM.
  });
  const observed = {
    channelId: 'c'.repeat(64), balance: '10000', totalClaimed: '0',
    sampledAt: 1000, chainTime: 4050, withdrawInitiatedAt: 500, withdrawDelay: 3600,
  };
  const paid = { totalClaimed: '3000', receiverClaimed: '3000', receiverSettled: '3000', sellerBalance: '3000' };

  test('retained lab bundles reject changed ceilings, channels, unknown fields and external origins', () => {
    for (const change of [
      b => { b.snapshot.origin = 'https://example.com'; },
      b => { b.approval.maxClaimableAmount = '6000'; },
      b => { b.approval.channelId = '3'.repeat(64); },
      b => { b.approval.replay = true; },
      b => { b.signature = '0x00'; },
      b => { b.privateKey = 'never accepted'; },
      b => { b.snapshot.config.receiverAuthorizer = addr('d'); },
    ]) {
      const b = fixture(); change(b);
      assert.throws(() => validateBundle(b));
    }
    assert.equal(validateBundle(fixture()).approval.maxClaimableAmount, '3000');
  });

  test('a fresh seller claims the retained ceiling during the critical window and settles exactly once', async () => {
    const bundle = fixture(), original = canonical(bundle), actions = [];
    const result = await recoverRetained(bundle, {
      observe: async () => ({ ...observed }), time: () => 1000, accounting: async () => ({ ...paid }),
      transact: async (retained, operation) => {
        assert.equal(canonical(retained), original);
        actions.push(operation);
        return { operation, confirmedLocalFixture: true };
      },
    });
    assert.equal(result.outcome, 'claimed-and-settled');
    assert.equal(result.action, 'claim-critical');
    assert.deepEqual(actions, ['claim', 'settle']);
    assert.equal(canonical(bundle), original);
  });

  test('restart after a confirmed claim submits only settlement and never raises authorization', async () => {
    const actions = [];
    const result = await recoverRetained(fixture(), {
      observe: async () => ({ ...observed, balance: '3000', totalClaimed: '3000', withdrawInitiatedAt: 0 }),
      time: () => 1000, accounting: async () => ({ ...paid }),
      transact: async (_bundle, operation) => { actions.push(operation); return { operation }; },
    });
    assert.equal(result.outcome, 'already-claimed-and-settled');
    assert.deepEqual(actions, ['settle']);
  });

  test('withdrawal-first is reported as loss of backing with no seller submission', async () => {
    const result = await recoverRetained(fixture(), {
      observe: async () => ({ ...observed, balance: '0', totalClaimed: '0', withdrawInitiatedAt: 0 }),
      time: () => 1000,
      accounting: async () => ({ totalClaimed: '0', receiverSettled: '0', buyerBalance: '10000', sellerBalance: '0' }),
      transact: async () => assert.fail('unbacked recovery must not submit or reauthorize'),
    });
    assert.equal(result.outcome, 'lost-backing');
    assert.equal(result.action, 'insufficient-backing');
    assert.deepEqual(result.submitted, []);
    assert.equal(result.state.sellerBalance, '0');
  });

  test('stale, future and wrong-channel observations stop before submission', async () => {
    for (const [view, now] of [
      [{ ...observed }, 1016], [{ ...observed, sampledAt: 1001 }, 1000],
      [{ ...observed, channelId: '4'.repeat(64) }, 1000],
    ]) {
      await assert.rejects(recoverRetained(fixture(), {
        observe: async () => view, time: () => now,
        transact: async () => assert.fail('unsafe state must not submit'),
        accounting: async () => assert.fail('unsafe state must not report recovery'),
      }));
    }
  });

  test('an uncertain claim submission stops without settlement or implicit retry', async () => {
    const actions = [];
    await assert.rejects(recoverRetained(fixture(), {
      observe: async () => ({ ...observed }), time: () => 1000,
      transact: async (_bundle, operation) => { actions.push(operation); throw new Error('uncertain local receipt'); },
      accounting: async () => assert.fail('uncertain submission cannot report success'),
    }), /uncertain local receipt/);
    assert.deepEqual(actions, ['claim']);
  });

  test('success requires confirmed claimed and settled amounts and the exact mock seller balance', async () => {
    for (const state of [{ ...paid, receiverSettled: '0' }, { ...paid, sellerBalance: '0' }]) {
      await assert.rejects(recoverRetained(fixture(), {
        observe: async () => ({ ...observed }), time: () => 1000,
        transact: async (_bundle, operation) => ({ operation }), accounting: async () => state,
      }), /accounting mismatch/);
    }
  });

  test('the retention CLI writes a private durable artifact and refuses overwrite or malformed bundles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'silkbroad-retained-'));
    try {
      const source = join(dir, 'offered.json'), retained = join(dir, 'retained.json');
      const bytes = canonical(fixture());
      await writeFile(source, bytes);
      const run = (...args) => invoke(process.execPath, [resolve(process.argv[1]), '--lab-worker', ...args], {
        env: { PATH: process.env.PATH }, timeout: 8000, maxBuffer: 16384,
      });
      const first = JSON.parse((await run('retain', source, retained)).stdout);
      assert.equal(first.outcome, 'retained');
      assert.equal(first.voucherSha256, sha256(Buffer.from(bytes)));
      assert.equal(await readFile(retained, 'utf8'), bytes);
      assert.equal((await stat(retained)).mode & 0o777, 0o600);
      await assert.rejects(run('retain', source, retained), error => error.code === 1 && error.stdout === '');
      assert.equal(await readFile(retained, 'utf8'), bytes);
      await writeFile(source, JSON.stringify({ unexpected: 'fixture' }));
      await assert.rejects(run('retain', source, join(dir, 'invalid.json')),
        error => error.code === 1 && error.stdout === '');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
