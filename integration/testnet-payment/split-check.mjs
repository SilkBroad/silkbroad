// Channel fee split: the offline address, its limits, the payout transaction and the CLI flags.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeEventTopics, getAddress, pad } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { serveX402, servePayment } from './cli.mjs';
import { TOKEN_ABI } from './exact.mjs';
import { collectSplit, SPLIT_WAREHOUSE, splitAddress } from './split.mjs';

const token = '0x7C2c473fE8587491e8c1Acb74C30Bb9ed022e620';
const seller = '0xa5027D273FDCc75aa300fB4164b10B8daC8b99F4', channel = '0x89C81dC6d970861106e82b5687125E3267eBa465';
const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
const run = args => new Promise(resolve => execFile(process.execPath, [cli, ...args], (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));

test('split address equals what the factory on Base Sepolia predicts (read 2026-12-25)', () => {
  assert.equal(splitAddress({ seller, channel, bps: 1 }), '0xd4b7d9D8DE0077714294ebe30F203e5752A04A9a');
  assert.equal(splitAddress({ seller, channel, bps: 300 }), '0x5cea64E70df6eeF441A08A7bcffb0e6602BD1149');
  assert.equal(splitAddress({ seller: seller.toLowerCase(), channel, bps: 1000 }), '0xCA893126b340C7bA4cec6566b9BD52E7452432AD');
  assert.notEqual(splitAddress({ seller: channel, channel: seller, bps: 300 }), splitAddress({ seller, channel, bps: 300 }));
});

test('split terms: no fee over 10%, no zero fee, no self-dealing, real addresses only', () => {
  for (const bps of [0, 1001, 2.5, -1, '300', undefined]) assert.throws(() => splitAddress({ seller, channel, bps }), /basis points/);
  assert.throws(() => splitAddress({ seller, channel: seller.toLowerCase(), bps: 300 }), /must not be the seller/);
  assert.throws(() => splitAddress({ seller, channel: '0x' + '0'.repeat(40), bps: 300 }), /zero address/);
  assert.throws(() => splitAddress({ seller: 'me', channel, bps: 300 }), /EVM address/);
});

function chain({ balance, predicted = splitAddress({ seller, channel, bps: 300 }), paid = [] }) {
  const sent = [];
  const logs = paid.map(([to, atoms]) => ({ address: token, data: encodeAbiParameters([{ type: 'uint256' }], [atoms]),
    topics: encodeEventTopics({ abi: TOKEN_ABI, eventName: 'Transfer', args: { from: SPLIT_WAREHOUSE, to } }) }));
  return { sent,
    pub: {
      readContract: async ({ functionName }) => functionName === 'balanceOf' ? balance : predicted,
      simulateContract: async request => ({ request }),
      waitForTransactionReceipt: async () => ({ status: 'success', gasUsed: 300_000n, logs }) },
    wallet: { writeContract: async request => { sent.push(request); return '0x' + '1'.repeat(64); } } };
}
const terms = { seller, channel, bps: 300 };

test('collect: one transaction pays both sides; only a withdrawal may fail', async () => {
  const c = chain({ balance: 30_000n, paid: [[seller, 29_098n], [channel, 898n]] });
  const got = await collectSplit({ terms, token, ...c });
  assert.deepEqual([got.collected, got.seller.atoms, got.channel.atoms], [true, 29_098, 898]);
  assert.equal(c.sent.length, 1);
  assert.deepEqual(c.sent[0].args[0].map(call => call.allowFailure), [false, false, true, true]);
  // A blocked channel does not stop the seller: its share just stays in the warehouse.
  assert.equal((await collectSplit({ terms, token, ...chain({ balance: 30_000n, paid: [[seller, 29_098n]] }) })).channel.atoms, 0);
});

test('collect: nothing is sent below the minimum or when the factory disagrees', async () => {
  const small = chain({ balance: 900n });
  assert.deepEqual(await collectSplit({ terms, token, minAtoms: 1000, ...small }), { split: splitAddress(terms), collected: false, balance: 900 });
  const other = chain({ balance: 30_000n, predicted: getAddress(pad('0x1', { size: 20 })) });
  await assert.rejects(collectSplit({ terms, token, ...other }), /another address/);
  assert.equal(small.sent.length + other.sent.length, 0);
});

test('sellers: --channel changes payTo on test networks and is refused on mainnet, resales and escrows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-split-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const walletFile = join(dir, 'w.evmkey'), key = generatePrivateKey();
  writeFileSync(walletFile, key, { mode: 0o600 });
  const own = privateKeyToAccount(key).address;
  const split = splitAddress({ seller: own, channel, bps: 300 });
  const base = { network: 'base-sepolia', token, walletFile, log() {} };
  let n = 0;
  const serve = extra => servePayment({ ...base, journalFile: join(dir, n++ + '.sqlite'), ...extra });

  const plain = serve({}), viaChannel = serve({ channel: { address: channel, bps: 300 } });
  t.after(() => { plain.journal.close(); viaChannel.journal.close(); });
  assert.equal(plain.payTo, own);
  assert.equal(viaChannel.payTo, split);
  assert.equal(viaChannel.hook.details.payTo, split);
  assert.equal(viaChannel.tunnelHook.details.payTo, split);

  const connector = { service: 'text/echo-v1', validate() {}, async *run() { yield '1'; } };
  const x402 = await serveX402({ ...base, journalFile: join(dir, 'x.sqlite'), connector, atoms: 1000, channel: { address: channel, bps: 300 } });
  t.after(async () => { await x402.close(); x402.journal.close(); });
  assert.equal((await (await fetch(x402.resourceUrl)).json()).accepts[0].payTo, split);

  const fee = { address: channel, bps: 300 };
  const mainnet = { network: 'base', token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', mainnet: true, channel: fee };
  assert.throws(() => serve(mainnet), /only on test networks/);
  await assert.rejects(serveX402({ ...base, ...mainnet, journalFile: join(dir, 'm.sqlite'), connector, atoms: 1000 }), /only on test networks/);
  assert.throws(() => serve({ channel: fee, settleFirst: true, rpc: 'http://127.0.0.1:1' }), /plain payments/);
  assert.throws(() => serve({ channel: fee, escrow: { contract: token, reviewers: [channel], maxSeconds: 86400 } }), /plain payments/);
});

test('silkbroad channel-split prints the address offline and refuses mainnet and half-given flags', async () => {
  const flags = ['channel-split', '--seller', seller, '--channel', channel];
  const ok = await run([...flags, '--channel-bps', '300']);
  assert.equal(JSON.parse(ok.stdout).split, '0x5cea64E70df6eeF441A08A7bcffb0e6602BD1149', ok.stderr);
  assert.match((await run(flags)).stderr, /--channel-bps/);
  assert.match((await run([...flags, '--channel-bps', '300', '--pay', 'base', '--pay-token', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    '--pay-wallet', '/nonexistent', '--pay-rpc', 'http://127.0.0.1:1'])).stderr, /mainnet/);
});
