#!/usr/bin/env node
// Tops up two disposable TEST-ONLY wallets on Base Sepolia for a one-off trade between two hosts:
// test ETH to the seller (gas for settlement) and test-token atoms to the buyer. The token has no
// plain transfer, so the token holder signs one EIP-3009 authorization and the gas wallet submits it.
//   node fund.mjs --rpc URL --gas-wallet EVMKEY --token-wallet EVMKEY --seller ADDR --wei N --buyer ADDR --atoms N
//   node fund.mjs --rpc URL --wait --seller ADDR --wei N --buyer ADDR --atoms N   # polls until both are funded
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPublicClient, createWalletClient, getAddress, http, parseSignature, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { TOKEN_ABI } from './exact.mjs';

export const TEST_TOKEN = getAddress('0x4ed1ff679e295d36af42a40087878bce203062ac');
const CHAIN_ID = 84532;
const LIMITS = { wei: 2_000_000_000_000_000n, atoms: 100_000n }; // tiny on purpose: disposable wallets

export function fundingPlan({ seller, buyer, wei, atoms }) {
  const plan = { seller: getAddress(seller), buyer: getAddress(buyer), wei: BigInt(wei), atoms: BigInt(atoms) };
  for (const k of ['wei', 'atoms']) {
    if (plan[k] <= 0n || plan[k] > LIMITS[k]) throw new Error(`--${k} must be 1..${LIMITS[k]}`);
  }
  return plan;
}

export function authorizationFor({ from, to, atoms, now, nonce }) {
  return {
    domain: { name: 'SilkBroad Test Dollar', version: '2', chainId: CHAIN_ID, verifyingContract: TEST_TOKEN },
    types: { TransferWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { from: getAddress(from), to: getAddress(to), value: atoms, validAfter: 0n, validBefore: BigInt(now + 3600), nonce },
  };
}

async function main() {
  const { values: o } = parseArgs({ options: { wait: { type: 'boolean' }, ...Object.fromEntries(
    ['rpc', 'gas-wallet', 'token-wallet', 'seller', 'buyer', 'wei', 'atoms', 'timeout'].map(n => [n, { type: 'string' }])) } });
  if (!o.rpc) throw new Error('missing --rpc');
  const plan = fundingPlan(o);
  const chain = { id: CHAIN_ID, name: 'base-sepolia', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [o.rpc] } } };
  const pub = createPublicClient({ chain, transport: http(o.rpc) });
  if (await pub.getChainId() !== CHAIN_ID) throw new Error('RPC is not Base Sepolia');
  const balances = async () => ({
    wei: await pub.getBalance({ address: plan.seller }),
    atoms: await pub.readContract({ address: TEST_TOKEN, abi: TOKEN_ABI, functionName: 'balanceOf', args: [plan.buyer] }),
  });

  if (o.wait) {
    const deadline = Date.now() + Number(o.timeout ?? 1800) * 1000;
    for (;;) {
      const b = await balances();
      if (b.wei >= plan.wei && b.atoms >= plan.atoms) return console.log(JSON.stringify({ funded: true, wei: String(b.wei), atoms: String(b.atoms) }));
      if (Date.now() > deadline) throw new Error('not funded in time');
      await new Promise(r => setTimeout(r, 10_000));
    }
  }

  const gas = privateKeyToAccount(readFileSync(o['gas-wallet'], 'utf8').trim());
  const holder = privateKeyToAccount(readFileSync(o['token-wallet'], 'utf8').trim());
  const wallet = createWalletClient({ account: gas, chain, transport: http(o.rpc) });
  const ethTx = await wallet.sendTransaction({ to: plan.seller, value: plan.wei });
  await pub.waitForTransactionReceipt({ hash: ethTx, timeout: 120_000 });
  const typed = authorizationFor({ from: holder.address, to: plan.buyer, atoms: plan.atoms,
    now: Math.floor(Date.now() / 1000), nonce: toHex(randomBytes(32)) });
  const { v, r, s } = parseSignature(await holder.signTypedData(typed));
  const m = typed.message;
  const tokenTx = await wallet.writeContract({ address: TEST_TOKEN, abi: TOKEN_ABI, functionName: 'transferWithAuthorization',
    args: [m.from, m.to, m.value, m.validAfter, m.validBefore, m.nonce, Number(v), r, s] });
  const receipt = await pub.waitForTransactionReceipt({ hash: tokenTx, timeout: 120_000 });
  if (receipt.status !== 'success') throw new Error('token top-up reverted');
  console.log(JSON.stringify({ ethTx, tokenTx }));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
