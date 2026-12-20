#!/usr/bin/env node
// Deploys the valueless MockUSDC test token and mints the whole supply to one holder.
// Only Base Sepolia (84532) or local Anvil (31337). Prints the token address.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createPublicClient, createWalletClient, encodeAbiParameters, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const { values: o } = parseArgs({ options: Object.fromEntries(
  ['rpc', 'chain', 'deployer-wallet', 'holder', 'atoms'].map(n => [n, { type: 'string' }])) });
for (const name of ['rpc', 'chain', 'deployer-wallet', 'holder']) if (!o[name]) throw new Error('missing --' + name);
const id = Number(o.chain);
if (id !== 84532 && id !== 31337) throw new Error('only Base Sepolia (84532) or local Anvil (31337)');
const chain = { id, name: 'test', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [o.rpc] } } };
const pub = createPublicClient({ chain, transport: http(o.rpc) });
if (await pub.getChainId() !== id) throw new Error('RPC reports a different chain');
const account = privateKeyToAccount(readFileSync(o['deployer-wallet'], 'utf8').trim());
const bin = readFileSync(new URL('./MockUSDC.bin', import.meta.url), 'utf8').trim();
const data = '0x' + bin + encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }],
  [getAddress(o.holder), BigInt(o.atoms ?? 1_000_000)]).slice(2);
const hash = await createWalletClient({ account, chain, transport: http(o.rpc) }).sendTransaction({ data });
const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
if (receipt.status !== 'success') throw new Error('deployment reverted');
console.log(JSON.stringify({ token: receipt.contractAddress, tx: hash, block: Number(receipt.blockNumber) }));
