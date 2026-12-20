#!/usr/bin/env node
// One inference job paid with one EIP-3009 test-token transfer, buyer -> seller.
// Passes only when the transfer is in a finalized canonical block and exactly
// one durable journal record matches the verified job. Refuses Base mainnet.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPublicClient, createWalletClient, getAddress, hashDomain, http, parseEventLogs, parseSignature } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { cli, eventually, withNodes } from '../../support/local-demo.mjs';
import { makeJob, requestJob } from '../../src/buyer.mjs';
import { clock, envelopeID, insist, loadKey, parsePeer } from '../../src/protocol.mjs';
import { PaymentJournal, TOKEN_ABI, checkAuthorization, paymentNonce, typedAuthorization } from './exact.mjs';

const NETWORKS = {
  84532: { name: 'Base Sepolia', token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }, // Circle test USDC
  31337: { name: 'local Anvil' },
};
const ATOMS_PER_CREDIT = 1000; // 3-credit job = 3000 atoms = 0.003 test USDC
const MAX_ATOMS = 10_000;      // hard ceiling per run: 0.01 test USDC

const { values: o } = parseArgs({ options: Object.fromEntries(
  ['rpc', 'rpc2', 'chain', 'token', 'buyer-wallet', 'seller-wallet', 'journal', 'prompt', 'finality-timeout'].map(n => [n, { type: 'string' }])) });
for (const name of ['rpc', 'chain', 'buyer-wallet', 'seller-wallet', 'journal']) insist(o[name], 'missing --' + name);
const chainId = Number(o.chain);
const network = NETWORKS[chainId];
insist(network, 'only Base Sepolia (84532) or local Anvil (31337) are allowed; no mainnet');
const token = getAddress(o.token ?? network.token ?? insist(false, 'missing --token'));
const tokenKind = network.token && token === getAddress(network.token) ? 'circle-test-usdc' : 'own-test-token';
const log = (step, data = {}) => console.log(JSON.stringify({ step, ...data }));
const wallet = path => privateKeyToAccount(readFileSync(path, 'utf8').trim());
const chain = { id: chainId, name: network.name, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [o.rpc] } } };
const pub = createPublicClient({ chain, transport: http(o.rpc) });
const second = o.rpc2 ? createPublicClient({ chain, transport: http(o.rpc2) }) : null;
insist(chainId === 31337 || second, 'a second independent --rpc2 is required off Anvil');
const buyer = wallet(o['buyer-wallet']);
const seller = wallet(o['seller-wallet']);
insist(buyer.address !== seller.address, 'buyer and seller wallets must differ');
const read = (functionName, args = [], extra = {}) => pub.readContract({ address: token, abi: TOKEN_ABI, functionName, args, ...extra });
const journal = new PaymentJournal(o.journal);

async function preflight(atoms) {
  for (const client of [pub, second].filter(Boolean)) insist(await client.getChainId() === chainId, 'RPC reports a different chain');
  insist((await pub.getCode({ address: token }))?.length > 2, 'no token code at address');
  const [decimals, name, version, separator] = await Promise.all(['decimals', 'name', 'version', 'DOMAIN_SEPARATOR'].map(f => read(f)));
  insist(decimals === 6, 'token does not use 6 decimals');
  const domain = { name, version, chainId, verifyingContract: token };
  insist(hashDomain({ domain, types: { EIP712Domain: [
    { name: 'name', type: 'string' }, { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }] } }) === separator,
  'token EIP-712 domain does not match its on-chain separator');
  const [usdc, gasWei] = await Promise.all([read('balanceOf', [buyer.address]), pub.getBalance({ address: seller.address })]);
  log('preflight', { network: network.name, token, tokenKind, tokenName: name, buyer: buyer.address, seller: seller.address,
    buyerTokenAtoms: String(usdc), sellerGasWei: String(gasWei) });
  insist(usdc >= BigInt(atoms), 'buyer needs test USDC: send some to ' + buyer.address);
  insist(gasWei > 0n, 'seller needs a little test ETH for gas: send some to ' + seller.address);
  return { name, version };
}

// Final means: status 1, in a block at or below the finalized head, and that
// block hash is still canonical on every RPC we were given.
async function finalize(row) {
  const deadline = Date.now() + Number(o['finality-timeout'] ?? 2400) * 1000;
  const receipt = await pub.waitForTransactionReceipt({ hash: row.tx_hash, timeout: 120_000 });
  insist(receipt.status === 'success', 'payment transaction reverted');
  log('included', { tx: row.tx_hash, block: String(receipt.blockNumber) });
  for (;;) {
    const heads = await Promise.all([pub, second].filter(Boolean).map(c => c.getBlock({ blockTag: 'finalized' })));
    if (heads.every(head => head.number >= receipt.blockNumber)) break;
    insist(Date.now() < deadline, 'not finalized before timeout; rerun with the same --journal to resume');
    await sleep(chainId === 31337 ? 200 : 15_000);
  }
  const now = await pub.getTransactionReceipt({ hash: row.tx_hash });
  for (const client of [pub, second].filter(Boolean)) {
    insist((await client.getBlock({ blockNumber: now.blockNumber })).hash === now.blockHash, 'receipt block is not canonical');
  }
  const transfers = parseEventLogs({ abi: TOKEN_ABI, eventName: 'Transfer', logs: now.logs })
    .filter(l => getAddress(l.address) === token);
  insist(transfers.length === 1 && transfers[0].args.from === row.payer && transfers[0].args.to === row.payee &&
    transfers[0].args.value === BigInt(row.atoms), 'transaction did not make exactly the expected transfer');
  insist(await read('authorizationState', [row.payer, row.nonce]), 'authorization not consumed');
  const at = block => Promise.all([row.payer, row.payee].map(a => read('balanceOf', [a], { blockNumber: block })));
  const [before, after] = await Promise.all([at(now.blockNumber - 1n), at(now.blockNumber)]);
  journal.advance(row.job_id, 'finalized', { block_number: Number(now.blockNumber), block_hash: now.blockHash });
  log('finalized', { tx: row.tx_hash, block: Number(now.blockNumber), blockHash: now.blockHash,
    buyerDeltaInBlock: String(after[0] - before[0]), sellerDeltaInBlock: String(after[1] - before[1]) });
}

async function submit(row) {
  if (await read('authorizationState', [row.payer, row.nonce])) {
    insist(false, 'authorization already used on chain but no transaction recorded; reconcile manually, do not re-sign');
  }
  const { v, r, s } = parseSignature(row.signature);
  const request = { address: token, abi: TOKEN_ABI, functionName: 'transferWithAuthorization', account: seller,
    args: [row.payer, row.payee, BigInt(row.atoms), 0n, BigInt(row.valid_before), row.nonce, Number(v), r, s] };
  await pub.simulateContract(request);
  const hash = await createWalletClient({ account: seller, chain, transport: http(o.rpc) }).writeContract(request);
  journal.advance(row.job_id, 'submitted', { tx_hash: hash });
  log('submitted', { tx: hash });
  return journal.get(row.job_id);
}

try {
  const pending = journal.pending();
  insist(pending.length <= 1, 'more than one unfinished payment in this journal');
  if (pending.length) {
    // Resume only. Never run a second job or sign again while one payment is unresolved.
    let row = pending[0];
    log('resume', { jobId: row.job_id, state: row.state });
    insist(row.state !== 'signed', 'job was dispatched without a verified receipt; delivery is unknown, so no payment is submitted');
    if (row.state === 'delivered') row = await submit(row);
    await finalize(row);
  } else {
    await withNodes(async nodes => {
      const offer = await eventually(async () => JSON.parse(await cli('list', '--node', nodes.buyerOrigin))
        .find(ad => ad.body.side === 'offer' && ad.publicKey === nodes.sellerID), 'buyer discovered the offer');
      const atoms = offer.body.terms.price * ATOMS_PER_CREDIT;
      insist(atoms <= MAX_ATOMS, 'job price exceeds this script\'s ceiling');
      const { name, version } = await preflight(atoms);
      const job = makeJob(offer, loadKey(nodes.buyerKey), offer.body.terms.price, { prompt: o.prompt ?? 'Hello SilkBroad' });
      const jobId = envelopeID(job);
      const validBefore = clock() + 3600;
      const terms = { chainId, token, name, version, from: buyer.address, to: seller.address, atoms, validAfter: 0, validBefore, jobId };
      // Buyer: authorize exactly this job's price, bound to this job, before dispatch.
      const signature = await buyer.signTypedData(typedAuthorization(terms));
      journal.sign({ jobId, chainId, token, payer: buyer.address, payee: seller.address, atoms, validBefore, signature });
      log('authorized', { jobId, atoms, nonce: paymentNonce(jobId) });
      // Seller: verify the authorization, then deliver through the normal signed protocol.
      await checkAuthorization(terms, signature, clock());
      const { output, receipt } = await requestJob(parsePeer(nodes.sellerPeer), offer, job);
      journal.advance(jobId, 'delivered', { receipt_id: envelopeID(receipt) });
      log('delivered', { receiptId: envelopeID(receipt), outputBytes: Buffer.byteLength(output) });
      await finalize(await submit(journal.get(jobId)));
    });
  }
  const rows = journal.all();
  const done = rows.at(-1);
  insist(rows.filter(r => r.job_id === done.job_id).length === 1 && done.state === 'finalized', 'journal does not hold exactly one finalized record');
  log('PASS', { network: network.name, token, tokenKind, jobId: done.job_id, receiptId: done.receipt_id, tx: done.tx_hash, atoms: done.atoms,
    payer: done.payer, payee: done.payee });
} catch (error) {
  log('FAIL', { error: String(error.shortMessage ?? error.message) });
  process.exitCode = 1;
} finally {
  journal.close();
}
