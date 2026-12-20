// Explicit-only private Anvil integration test. Snapshot/revert is a simulated rollback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { canonical, clock, publicID, sha256, sign } from '../../src/protocol.mjs';
import { readAnvilChannel } from '../../src/settlement/anvil.mjs';
import { SettlementJournal } from '../../src/settlement/journal.mjs';
import { assessClaim } from '../../src/settlement/policy.mjs';

const invoke = promisify(execFile);
const preview = fileURLToPath(new URL('../../scripts/anvil-snapshot.mjs', import.meta.url));
const type = '(address,address,address,address,address,uint40,bytes32)';
const env = { PATH: process.env.PATH, RAYON_NUM_THREADS: '2' };
const word = a => a.slice(2).padStart(64, '0');

function snapshotCLI(input) {
  return new Promise((resolve_, reject) => {
    const child = spawn(process.execPath, [preview], { stdio: 'pipe', env, timeout: 10000 });
    let stdout = '', stderr = '';
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr += b; });
    child.on('close', code => resolve_({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

test('simulated rollback invalidates cached claim evidence; fresh observations never add buyer authorization', {
  timeout: 120000,
}, async t => {
  for (const key of ['X402_EVM', 'FORGE', 'CAST', 'ANVIL', 'SOLC']) {
    assert.ok(process.env[key] && resolve(process.env[key]) === process.env[key], 'set absolute ' + key);
  }
  const upstream = process.env.X402_EVM;
  const revision = (await invoke('git', ['-C', upstream, 'rev-parse', 'HEAD'], { env })).stdout.trim();
  assert.equal(revision, 'a7aee5c8a514e940048e68bf084edaa8eb77f569');
  await invoke('git', ['-C', upstream, 'diff', '--quiet'], { env });
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-simulated-rollback-'));
  let daemon, closed, proxy;
  const cast = async (...args) => (await invoke(process.env.CAST, args, {
    env, timeout: 15000, maxBuffer: 128 * 1024,
  })).stdout.trim();
  try {
    // Parse only the loopback listener line; never print Anvil's disposable account log.
    daemon = spawn(process.env.ANVIL, ['--host', '127.0.0.1', '--port', '0',
      '--chain-id', '31337', '--accounts', '2'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    closed = once(daemon, 'close');
    void closed.catch(() => {});
    let origin, pending = '';
    daemon.stdout.on('data', bytes => {
      pending = (pending + bytes).slice(-16384);
      const found = pending.match(/Listening on (127\.0\.0\.1:[0-9]+)/);
      if (found) origin = 'http://' + found[1];
    });
    for (let i = 0; i < 100 && !origin; i++) {
      assert.equal(daemon.exitCode, null, 'local Anvil exited during startup');
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(origin, 'local Anvil listener missing');
    const rpc = async (method, params = []) => {
      const response = await fetch(origin, { method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      assert.equal(response.status, 200);
      const row = await response.json();
      assert.equal(row.error, undefined, 'local RPC rejected ' + method);
      assert.ok(Object.hasOwn(row, 'result'));
      return row.result;
    };
    assert.equal(await rpc('eth_chainId'), '0x7a69');
    const [buyer, seller] = await rpc('eth_accounts');
    const send = async (from, to, signature, ...args) => {
      const receipt = JSON.parse(await cast('send', '--rpc-url', origin, '--unlocked', '--from', from,
        '--confirmations', '1', '--json', to, signature, ...args));
      assert.equal(receipt.status, '0x1');
      assert.equal((await rpc('eth_getBlockByNumber', [receipt.blockNumber, false])).hash, receipt.blockHash);
      return receipt;
    };
    const deploy = async (target, ...args) => {
      const result = await invoke(process.env.FORGE, ['create', target, '--offline', '--use', process.env.SOLC,
        '--rpc-url', origin, '--broadcast', '--unlocked', '--from', buyer, '--json', ...args],
      { cwd: upstream, env, timeout: 30000, maxBuffer: 128 * 1024 });
      return JSON.parse(result.stdout).deployedTo.toLowerCase();
    };
    const contract = await deploy('src/x402BatchSettlement.sol:x402BatchSettlement');
    const token = await deploy('test/mocks/MockERC20.sol:MockERC20', '--constructor-args', 'Rollback Mock', 'MOCK', '6');
    const collector = await deploy('test/mocks/MockBatchDepositCollectors.sol:MockDepositCollector');
    const zero = '0x' + '0'.repeat(40), salt = randomBytes(32).toString('hex');
    const channel = '(' + [buyer, zero, seller, seller, token, 3600, '0x' + salt].join(',') + ')';
    const id = await cast('call', '--rpc-url', origin, contract, 'getChannelId(' + type + ')(bytes32)', channel);
    const code = await cast('code', '--rpc-url', origin, contract);
    const config = { origin, contract, channelId: id.slice(2), runtimeSha256: sha256(Buffer.from(code.slice(2), 'hex')),
      config: { payer: buyer, payerAuthorizer: zero, receiver: seller, receiverAuthorizer: seller,
        token, withdrawDelay: 3600, salt } };
    await send(buyer, token, 'mint(address,uint256)', buyer, '10000');
    await send(buyer, token, 'approve(address,uint256)', collector, '10000');
    await send(buyer, contract, 'deposit(' + type + ',uint128,address,bytes)', channel, '10000', collector, '0x');

    // Only this private, existing Anvil test-account rail supplies the fixture voucher.
    // There is no wallet signer component or key import.
    const key = generateKeyPairSync('ed25519').privateKey, requestHash = 'a'.repeat(64);
    const receipt = sign('receipt', { requestHash, outputHash: 'b'.repeat(64), seq: 1,
      simulatedCharged: 3, settlement: 'local-simulation-only' }, key);
    const quote = { channelId: config.channelId, seller: publicID(key), requestHash, expectedCredits: 3,
      amountAtoms: '3000', totalBudgetAtoms: '3000' };
    const db = join(dir, 'buyer.db');
    let observed = await readAnvilChannel(config), journal = new SettlementJournal(db);
    let approval;
    try {
      journal.bindLabChannel({ channelId: config.channelId, totalBudgetAtoms: '3000',
        assertFreshChannel: true, observed, now: clock() });
      approval = journal.approve({ quote, receipt, observed, now: clock() });
    } finally { journal.close(); }
    assert.equal(approval.maxClaimableAmount, '3000');
    const journalHash = sha256(await readFile(db));
    const typed = {
      types: {
        EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
        Voucher: [{ name: 'channelId', type: 'bytes32' }, { name: 'maxClaimableAmount', type: 'uint128' }],
      },
      primaryType: 'Voucher', domain: { name: 'x402 Batch Settlement', version: '1', chainId: 31337, verifyingContract: contract },
      message: { channelId: id, maxClaimableAmount: 3000 },
    };
    const signature = await rpc('eth_signTypedData_v4', [buyer, typed]);
    assert.match(signature, /^0x[0-9a-fA-F]{130}$/);
    const voucherHash = sha256(Buffer.from(canonical({ id, ceiling: approval.maxClaimableAmount, signature })));

    const coherent = async () => {
      await readAnvilChannel(config);
      const tip = await rpc('eth_getBlockByNumber', ['latest', false]);
      const block = { blockHash: tip.hash, requireCanonical: true };
      const call = async (to, data, count) => {
        const raw = await rpc('eth_call', [{ to, data }, block]);
        assert.match(raw, /^0x[0-9a-f]+$/);
        assert.equal(raw.length, 2 + 64 * count);
        return raw.slice(2).match(/.{64}/g).map(v => BigInt('0x' + v).toString());
      };
      const [channelState, receiverState, buyerBalance, sellerBalance, escrowBalance] = await Promise.all([
        call(contract, '0x7a7ebd7b' + config.channelId, 2),
        call(contract, '0x21ff6389' + word(seller) + word(token), 2),
        call(token, '0x70a08231' + word(buyer), 1),
        call(token, '0x70a08231' + word(seller), 1),
        call(token, '0x70a08231' + word(contract), 1),
      ]);
      assert.equal((await rpc('eth_getBlockByNumber', [tip.number, false])).hash, tip.hash);
      return { blockHash: tip.hash, blockNumber: tip.number, channelBalance: channelState[0], claimed: channelState[1],
        receiverClaimed: receiverState[0], settled: receiverState[1], buyer: buyerBalance[0],
        seller: sellerBalance[0], escrow: escrowBalance[0] };
    };
    const initial = await coherent();
    assert.deepEqual([initial.claimed, initial.settled, initial.buyer, initial.seller, initial.escrow], ['0', '0', '0', '0', '10000']);
    const savepoint = await rpc('evm_snapshot');
    const row = '[((' + channel + ',3000),' + signature + ',3000)]';
    const claim = await send(seller, contract, 'claim(((' + type + ',uint128),bytes,uint128)[])', row);
    const settlement = await send(seller, contract, 'settle(address,address)', seller, token);
    const included = await coherent();
    assert.deepEqual([included.claimed, included.settled, included.seller, included.escrow], ['3000', '3000', '3000', '7000']);
    // These are included local transactions, never a public finality assertion.

    // Cache actual pre-rollback read responses, then replay them to the ordinary CLI.
    const cache = new Map(), seenTags = [];
    let mode = 'record';
    proxy = createServer(async (req, res) => {
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        const input = JSON.parse(body), key = canonical({ method: input.method, params: input.params });
        const lookup = input.method === 'eth_getBlockByNumber' && input.params[0] !== 'latest';
        let output;
        if (mode === 'cached-all' && !lookup) {
          assert.ok(cache.has(key), 'missing cached lab read'); output = cache.get(key);
        } else if (mode === 'orphan-tip' && input.method === 'eth_getBlockByNumber' && input.params[0] === 'latest') {
          output = cache.get(key);
        } else {
          const forwarded = await fetch(origin, { method: 'POST', signal: AbortSignal.timeout(5000),
            headers: { 'content-type': 'application/json' }, body });
          output = await forwarded.json();
        }
        if (['eth_call', 'eth_getCode'].includes(input.method)) seenTags.push(input.params.at(-1));
        if (mode === 'record') cache.set(key, output);
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ...output, id: input.id }));
      } catch { res.writeHead(500).end(); }
    });
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
    const proxied = { ...config, origin: 'http://127.0.0.1:' + proxy.address().port };
    const cached = await snapshotCLI(proxied);
    assert.equal(cached.code, 0, cached.stderr);
    const cachedView = JSON.parse(cached.stdout);
    assert.equal(cachedView.totalClaimed, '3000');
    assert.ok(seenTags.length > 0 && seenTags.every(tag => tag.blockHash === included.blockHash && tag.requireCanonical === true));

    assert.equal(await rpc('evm_revert', [savepoint]), true);
    // Mine replacements at the orphaned heights, with different timestamps/hashes.
    await rpc('evm_increaseTime', [100]);
    await rpc('evm_mine'); await rpc('evm_mine');
    assert.notEqual((await rpc('eth_getBlockByNumber', [included.blockNumber, false])).hash, included.blockHash);
    assert.equal(await rpc('eth_getTransactionReceipt', [claim.transactionHash]), null);
    assert.equal(await rpc('eth_getTransactionReceipt', [settlement.transactionHash]), null);
    const rolledBack = await coherent();
    assert.deepEqual([rolledBack.claimed, rolledBack.settled, rolledBack.buyer, rolledBack.seller, rolledBack.escrow],
      ['0', '0', '0', '0', '10000']);
    assert.notEqual(rolledBack.blockHash, included.blockHash);

    mode = 'orphan-tip';
    const orphan = await snapshotCLI(proxied);
    assert.equal(orphan.code, 1);
    assert.equal(orphan.stdout, '', 'orphaned evidence must emit no snapshot');
    mode = 'cached-all';
    const cachedState = await snapshotCLI(proxied);
    assert.equal(cachedState.code, 1);
    assert.equal(cachedState.stdout, '', 'cached claimed state must not be reported after rollback');
    assert.match(cachedState.stderr, /no longer canonical/);
    const freshCLI = await snapshotCLI(config);
    assert.equal(freshCLI.code, 0, freshCLI.stderr);
    observed = JSON.parse(freshCLI.stdout);
    assert.equal(observed.totalClaimed, '0');
    assert.equal(assessClaim({ channelId: config.channelId, voucherCeiling: '3000', observed, now: clock() }).action, 'claim-now');
    // An unexpired cached view can still say already-claimed: it is not settlement/finality proof.
    assert.equal(assessClaim({ channelId: config.channelId, voucherCeiling: '3000', observed: cachedView,
      now: cachedView.sampledAt }).action, 'already-claimed');

    for (const view of [cachedView, observed, observed]) {
      journal = new SettlementJournal(db);
      try {
        const replay = journal.approve({ quote, receipt, observed: view, now: clock() });
        assert.equal(replay.replay, true);
        assert.equal(replay.maxClaimableAmount, '3000');
      } finally { journal.close(); }
    }
    const check = new DatabaseSync(db, { readOnly: true });
    try {
      assert.equal(check.prepare('SELECT count(*) AS n FROM approvals').get().n, 1);
      assert.equal(check.prepare('SELECT cumulative FROM channel_limits').get().cumulative, '3000');
    } finally { check.close(); }
    assert.equal(sha256(await readFile(db)), journalHash);
    assert.equal(sha256(Buffer.from(canonical({ id, ceiling: approval.maxClaimableAmount, signature }))), voucherHash);
    t.diagnostic(JSON.stringify({ simulation: 'Anvil snapshot/revert, not public-network finality',
      before: initial, includedUnfinalized: included, afterRollback: rolledBack,
      staleCLIOutputs: [orphan.stdout, cachedState.stdout], buyerApprovals: 1, ceiling: '3000', journalUnchanged: true }));
  } finally {
    if (proxy) { proxy.closeAllConnections(); await new Promise(r => proxy.close(r)); }
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGTERM');
      const timer = setTimeout(() => daemon.kill('SIGKILL'), 1000);
      try { await closed; } finally { clearTimeout(timer); }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
