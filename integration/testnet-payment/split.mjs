// Channel fee: a seller may route the sales one channel brings (a catalog, a gateway, an agent shop) through a payment
// split, so the channel's share leaves the payment itself and nobody holds the other's money. The split is an ordinary
// address used as payTo: buyers, x402 clients and facilitators need no change, and the protocol itself has no fee.
// Contracts: the existing 0xSplits v2.2 PullSplit (https://github.com/0xSplits/splits-contracts-monorepo), created
// without an owner, so neither side can change the shares later. Pull, not push: a recipient that cannot receive the
// token (a blocked address) then never blocks the other one. docs/CHANNEL-FEES.md has the reasons and the limits.
import { concat, encodeAbiParameters, encodeFunctionData, getAddress, getCreate2Address, keccak256, parseAbi, parseEventLogs, zeroAddress, zeroHash } from 'viem';
import { insist } from '../../src/protocol.mjs';
import { TOKEN_ABI } from './exact.mjs';

// The same addresses on every chain 0xSplits supports, Base and Base Sepolia included.
export const SPLIT_FACTORY = getAddress('0x6b9118074ab15142d7524e8c4ea8f62a3bdb98f1');
export const SPLIT_IMPLEMENTATION = getAddress('0x98254aedb6b2c30b70483064367f0ba24ca86244');
export const SPLIT_WAREHOUSE = getAddress('0x8fb66f38cf86a3d5e8768f8f1754a24a6c661fb8');
const MULTICALL3 = getAddress('0xca11bde05977b3631167028862be2a173976ca11');
export const MAX_CHANNEL_BPS = 1000; // 10%
const TOTAL = 10_000;
// Fixed, because an estimate only covers the outer call: a withdrawal may fail (that is allowed) and would then run
// out of gas silently. Unused gas is not charged.
const COLLECT_GAS = 900_000n;

const SPLIT_TUPLE = { type: 'tuple', components: [{ name: 'recipients', type: 'address[]' }, { name: 'allocations', type: 'uint256[]' },
  { name: 'totalAllocation', type: 'uint256' }, { name: 'distributionIncentive', type: 'uint16' }] };
const SPLIT_STRUCT = 'struct Split { address[] recipients; uint256[] allocations; uint256 totalAllocation; uint16 distributionIncentive; }';
export const FACTORY_ABI = parseAbi([SPLIT_STRUCT,
  'function SPLIT_WALLET_IMPLEMENTATION() view returns (address)',
  'function predictDeterministicAddress(Split split, address owner, bytes32 salt) view returns (address)',
  'function createSplitDeterministic(Split split, address owner, address creator, bytes32 salt) returns (address)']);
const WALLET_ABI = parseAbi([SPLIT_STRUCT, 'function distribute(Split split, address token, address distributor)']);
const WAREHOUSE_ABI = parseAbi(['function withdraw(address owner, address token)']);
const MULTICALL_ABI = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)']);

const address = (value, label) => {
  insist(typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value), label + ' must be an EVM address');
  const a = getAddress(value.toLowerCase());
  insist(a !== zeroAddress, label + ' must not be the zero address');
  return a;
};

// The split's parameters. Both sides can rebuild them from { seller, channel, bps }, which is all they need to agree on.
export function splitParams({ seller, channel, bps }) {
  const recipients = [address(seller, 'seller'), address(channel, 'channel')];
  insist(recipients[0] !== recipients[1], 'the channel must not be the seller itself');
  insist(Number.isSafeInteger(bps) && bps >= 1 && bps <= MAX_CHANNEL_BPS, 'channel fee must be 1..' + MAX_CHANNEL_BPS + ' basis points');
  return { recipients, allocations: [BigInt(TOTAL - bps), BigInt(bps)], totalAllocation: BigInt(TOTAL), distributionIncentive: 0 };
}

// The payTo of one seller's sales through one channel, computed offline (CREATE2). It can be paid before the split
// exists on chain; collectSplit() creates it.
export function splitAddress(terms) {
  const salt = keccak256(concat([encodeAbiParameters([SPLIT_TUPLE, { type: 'address' }], [splitParams(terms), zeroAddress]), zeroHash]));
  // 0xSplits' modified minimal proxy (splits-v2 Clone.sol) around the implementation. Its create2 call passes 15 zero
  // bytes past the proxy's end, so they are part of the address.
  const bytecode = concat(['0x60593d8160093d39f336602c57343d527f', '0x9e4ac34f21c619cefc926c8bd93b54bf5a39c7ab2127a895af1cc0691d7e3dff',
    '0x593da1005b3d3d3d3d363d3d37363d73', SPLIT_IMPLEMENTATION, '0x5af43d3d93803e605757fd5bf3000000000000000000000000000000']);
  return getCreate2Address({ from: SPLIT_FACTORY, salt, bytecode });
}

// Pays out what a split holds, in one transaction that anyone may send: creates the split if needed, divides its
// balance and sends each side its share. minAtoms keeps a payout from costing more gas than it moves. The contracts
// keep one atom in the split and one per recipient.
export async function collectSplit({ terms, token, pub, wallet, account, minAtoms = 2, timeoutMs = 120_000 }) {
  const split = splitAddress(terms), params = splitParams(terms), asset = getAddress(token);
  const onChain = await pub.readContract({ address: SPLIT_FACTORY, abi: FACTORY_ABI, functionName: 'predictDeterministicAddress', args: [params, zeroAddress, zeroHash] });
  insist(getAddress(onChain) === split, 'the split factory on this chain gives another address: ' + onChain);
  const balance = await pub.readContract({ address: asset, abi: TOKEN_ABI, functionName: 'balanceOf', args: [split] });
  if (balance < BigInt(Math.max(2, minAtoms))) return { split, collected: false, balance: Number(balance) };
  const withdraw = owner => ({ target: SPLIT_WAREHOUSE, allowFailure: true,
    callData: encodeFunctionData({ abi: WAREHOUSE_ABI, functionName: 'withdraw', args: [owner, asset] }) });
  const calls = [
    { target: SPLIT_FACTORY, allowFailure: false, callData: encodeFunctionData({ abi: FACTORY_ABI, functionName: 'createSplitDeterministic', args: [params, zeroAddress, zeroAddress, zeroHash] }) },
    { target: split, allowFailure: false, callData: encodeFunctionData({ abi: WALLET_ABI, functionName: 'distribute', args: [params, asset, zeroAddress] }) },
    ...params.recipients.map(withdraw)];
  const { request } = await pub.simulateContract({ address: MULTICALL3, abi: MULTICALL_ABI, functionName: 'aggregate3', args: [calls], account, gas: COLLECT_GAS });
  const tx = await wallet.writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash: tx, timeout: timeoutMs });
  insist(receipt.status === 'success', 'collecting the split reverted: ' + tx);
  const sent = parseEventLogs({ abi: TOKEN_ABI, eventName: 'Transfer', logs: receipt.logs })
    .filter(l => getAddress(l.address) === asset && getAddress(l.args.from) === SPLIT_WAREHOUSE);
  const paid = to => Number(sent.filter(l => getAddress(l.args.to) === to).reduce((sum, l) => sum + l.args.value, 0n));
  const [seller, channel] = params.recipients;
  // A side that could not be paid keeps its share in the warehouse, where it can withdraw it at any time.
  return { split, collected: true, balance: Number(balance), tx, gasUsed: Number(receipt.gasUsed), seller: { address: seller, atoms: paid(seller) }, channel: { address: channel, atoms: paid(channel) } };
}
