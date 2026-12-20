#!/usr/bin/env node
// One paid x402 call from a seller's own wallet on Base mainnet: a facilitator Bazaar (PayAI) lists a resource
// only after one payment settled through it. Optionally swaps a small, capped amount of the wallet's ETH to USDC first
// (Uniswap v3 SwapRouter02, WETH/USDC 0.05% pool, minimum out = QuoterV2 quote less 3%). Run once, by hand or as a
// one-off cluster Job, deliberately: it spends real funds.
//   node pay-once.mjs --key FILE --url URL [--body JSON] [--method POST|GET] [--max ATOMS] [--swap-eth ETH --rpc URL]
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPublicClient, createWalletClient, getAddress, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { insist } from '../../src/protocol.mjs';
import { payX402 } from './x402-upstream.mjs';

export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const BASE_WETH = '0x4200000000000000000000000000000000000006';
export const SWAP_ROUTER = '0x2626664c2603336E57B271c5C0b26F421741e481'; // Uniswap SwapRouter02 on Base
export const QUOTER = '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a'; // Uniswap QuoterV2 on Base
export const MAX_SWAP_WEI = parseEther('0.0001');
export const MAX_PAY_ATOMS = 10_000; // $0.01
const POOL_FEE = 500;
const SLIPPAGE_BPS = 300n;

const QUOTER_ABI = [{ type: 'function', name: 'quoteExactInputSingle', stateMutability: 'nonpayable',
  inputs: [{ type: 'tuple', name: 'params', components: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' },
    { name: 'amountIn', type: 'uint256' }, { name: 'fee', type: 'uint24' }, { name: 'sqrtPriceLimitX96', type: 'uint160' }] }],
  outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'sqrtPriceX96After', type: 'uint160' },
    { name: 'initializedTicksCrossed', type: 'uint32' }, { name: 'gasEstimate', type: 'uint256' }] }];
export const ROUTER_ABI = [{ type: 'function', name: 'exactInputSingle', stateMutability: 'payable',
  inputs: [{ type: 'tuple', name: 'params', components: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' },
    { name: 'fee', type: 'uint24' }, { name: 'recipient', type: 'address' }, { name: 'amountIn', type: 'uint256' },
    { name: 'amountOutMinimum', type: 'uint256' }, { name: 'sqrtPriceLimitX96', type: 'uint160' }] }],
  outputs: [{ name: 'amountOut', type: 'uint256' }] }];
const BALANCE_ABI = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }],
  outputs: [{ type: 'uint256' }] }];

// ETH -> USDC into the same wallet. The router wraps msg.value itself when tokenIn is WETH.
export async function swapEthToUsdc({ pub, wallet, account, wei }) {
  insist(typeof wei === 'bigint' && wei > 0n && wei <= MAX_SWAP_WEI, 'swap must be more than 0 and at most 0.0001 ETH');
  const { result: [quoted] } = await pub.simulateContract({ address: QUOTER, abi: QUOTER_ABI, functionName: 'quoteExactInputSingle',
    args: [{ tokenIn: BASE_WETH, tokenOut: BASE_USDC, amountIn: wei, fee: POOL_FEE, sqrtPriceLimitX96: 0n }] });
  insist(quoted > 0n, 'quoter returned no USDC for the swap');
  const minOut = quoted * (10_000n - SLIPPAGE_BPS) / 10_000n;
  const hash = await wallet.writeContract({ account, address: SWAP_ROUTER, abi: ROUTER_ABI, functionName: 'exactInputSingle', value: wei,
    args: [{ tokenIn: BASE_WETH, tokenOut: BASE_USDC, fee: POOL_FEE, recipient: account.address, amountIn: wei,
      amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }] });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  insist(receipt.status === 'success', 'swap transaction reverted: ' + hash);
  return { hash, quoted, minOut };
}

export async function payOnce({ account, url, body = {}, method = 'POST', maxAtoms = 2000, swapWei, pub, wallet, fetch, log = console.log }) {
  insist(Number.isSafeInteger(maxAtoms) && maxAtoms > 0 && maxAtoms <= MAX_PAY_ATOMS, 'payment cap must be 1..' + MAX_PAY_ATOMS + ' atoms');
  if (swapWei !== undefined) {
    const swap = await swapEthToUsdc({ pub, wallet, account, wei: swapWei });
    log(JSON.stringify({ event: 'swap', hash: swap.hash, quotedAtoms: String(swap.quoted), minAtoms: String(swap.minOut) }));
  }
  if (pub) {
    const usdc = await pub.readContract({ address: BASE_USDC, abi: BALANCE_ABI, functionName: 'balanceOf', args: [account.address] });
    log(JSON.stringify({ event: 'usdc-balance', atoms: String(usdc) }));
    insist(usdc > 0n, 'wallet holds no USDC to pay with');
  }
  const result = await payX402({ url, body, method, account, maxAtoms, networks: ['eip155:8453'], assets: [BASE_USDC], fetch });
  log(JSON.stringify({ event: 'paid', status: result.status, paid: result.paid, receipt: result.receipt }));
  return result;
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const { values: o } = parseArgs({ options: { key: { type: 'string' }, url: { type: 'string' }, body: { type: 'string' },
    method: { type: 'string' }, max: { type: 'string' }, 'swap-eth': { type: 'string' }, rpc: { type: 'string' } } });
  if (!o.key || !o.url) { console.error('usage: pay-once.mjs --key FILE --url URL [--body JSON] [--method POST|GET] [--max ATOMS] [--swap-eth ETH --rpc URL]'); process.exit(2); }
  const account = privateKeyToAccount(readFileSync(o.key, 'utf8').trim());
  const rpc = o.rpc ?? 'https://mainnet.base.org';
  const pub = createPublicClient({ chain: base, transport: http(rpc) });
  const wallet = createWalletClient({ account, chain: base, transport: http(rpc) });
  console.log(JSON.stringify({ event: 'wallet', address: getAddress(account.address) }));
  await payOnce({ account, url: o.url, body: o.body ? JSON.parse(o.body) : {}, method: o.method ?? 'POST',
    maxAtoms: Number(o.max ?? 2000), swapWei: o['swap-eth'] === undefined ? undefined : parseEther(o['swap-eth']), pub, wallet })
    .catch(error => { console.error(String(error.shortMessage ?? error.message)); process.exit(1); });
}
