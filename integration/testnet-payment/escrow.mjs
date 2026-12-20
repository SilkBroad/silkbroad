// Settles one review escrow (#48) on chain from the verdict file `buy --verdict-out` saved: ReviewEscrow.settle with
// the reviewer's signature (pass pays the seller, fail refunds the buyer), or refundExpired once the deadline passed
// with no verdict. Anyone may submit; whoever does pays the gas. Waits for the seller to open the escrow if asked.
import { getAddress, parseEventLogs, parseSignature, recoverTypedDataAddress, zeroAddress } from 'viem';
import { insist } from '../../src/protocol.mjs';
import { ESCROW_ABI, typedVerdict } from './exact.mjs';

// A file without pass/verdict is a refund ticket (#212): `buy --verdict-out` writes one when the review never came back,
// and it is only good for refundExpired (refund = true).
export function readVerdict(text, { refund = false } = {}) {
  const v = JSON.parse(text);
  insist(v && typeof v === 'object', 'verdict file must be a JSON object');
  insist(Number.isSafeInteger(v.chainId) && v.chainId > 0, 'verdict file has no chain id');
  insist(typeof v.escrowId === 'string' && /^0x[0-9a-f]{64}$/i.test(v.escrowId), 'verdict file has no escrow id');
  const contract = getAddress(String(v.contract).toLowerCase());
  if (v.pass === undefined && v.verdict === undefined) {
    insist(refund, 'verdict file is a refund ticket (the review never came back): pass --refund-expired after its deadline');
    return { chainId: v.chainId, contract, escrowId: v.escrowId, deadline: Number(v.deadline) };
  }
  insist(typeof v.pass === 'boolean', 'verdict file has no pass/fail');
  insist(typeof v.verdict === 'string' && /^0x[0-9a-f]{130}$/i.test(v.verdict), 'verdict file has no verdict signature');
  return { chainId: v.chainId, contract, escrowId: v.escrowId, pass: v.pass, verdict: v.verdict, deadline: Number(v.deadline) };
}

// pub/wallet are viem clients for verdict.chainId. refund: call refundExpired instead of settle.
// Returns { status, escrowId, outcome: 'released' | 'refunded' | 'already-settled', tx? }.
export async function settleEscrow({ verdict, pub, wallet, account, refund = false, waitSeconds = 0, pollMs = 15_000,
  sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now(), log = () => {} }) {
  const { chainId, contract, escrowId, pass } = verdict;
  insist(await pub.getChainId() === chainId, 'RPC reports a different chain than the verdict');
  const read = () => pub.readContract({ address: contract, abi: ESCROW_ABI, functionName: 'escrows', args: [escrowId] });
  const until = now() + waitSeconds * 1000;
  let state = await read();
  while (state[1] === zeroAddress) {
    insist(now() < until, 'escrow is not open on chain yet (the seller opens it once its payment settles); retry later or pass --wait-open SECONDS');
    log('escrow-waiting', { escrowId });
    await sleep(pollMs);
    state = await read();
  }
  const [, , , reviewer, value, deadline] = state;
  if (value === 0n) return { status: 'escrow-settled', escrowId, outcome: 'already-settled' };
  let call;
  if (refund) {
    const block = await pub.getBlock({ blockTag: 'latest' });
    insist(block.timestamp >= deadline, 'escrow deadline has not passed yet: ' + new Date(Number(deadline) * 1000).toISOString());
    call = { functionName: 'refundExpired', args: [escrowId] };
  } else {
    // Check locally first, so a wrong verdict never costs gas.
    const signer = await recoverTypedDataAddress({ ...typedVerdict({ chainId, contract, escrowId, pass }), signature: verdict.verdict });
    insist(signer === getAddress(reviewer), 'verdict is not signed by the reviewer this escrow names');
    const { r, s, v, yParity } = parseSignature(verdict.verdict);
    call = { functionName: 'settle', args: [escrowId, pass, Number(v ?? 27n + BigInt(yParity)), r, s] };
  }
  const request = { address: contract, abi: ESCROW_ABI, account, ...call };
  await pub.simulateContract(request);
  const tx = await wallet.writeContract(request);
  log('escrow-submitted', { escrowId, tx });
  const receipt = await pub.waitForTransactionReceipt({ hash: tx });
  insist(receipt.status === 'success', 'escrow transaction reverted: ' + tx);
  const events = parseEventLogs({ abi: ESCROW_ABI, logs: receipt.logs })
    .filter(e => getAddress(e.address) === contract && e.args.escrowId.toLowerCase() === escrowId.toLowerCase());
  insist(events.length === 1, 'escrow transaction emitted no settlement event');
  return { status: 'escrow-settled', escrowId, outcome: events[0].eventName === 'Released' ? 'released' : 'refunded', tx,
    block: Number(receipt.blockNumber) };
}

// On-chain state of one escrow (#209): 'unopened', 'held' (value still in the contract), 'released' (paid the seller) or
// 'refunded' (back to the buyer). A settled escrow keeps only value = 0, so its outcome comes from the Released/Refunded
// event, searched from fromBlock (the open tx) forward in chunks small enough for public RPCs' getLogs range limits.
export async function escrowOutcome({ pub, contract, escrowId, fromBlock = 0, chunk = 10_000n }) {
  const [, buyer, , , value] = await pub.readContract({ address: contract, abi: ESCROW_ABI, functionName: 'escrows', args: [escrowId] });
  if (buyer === zeroAddress) return 'unopened';
  if (value > 0n) return 'held';
  const events = ESCROW_ABI.filter(item => item.name === 'Released' || item.name === 'Refunded');
  const latest = await pub.getBlockNumber();
  for (let from = BigInt(fromBlock); from <= latest; from += chunk) {
    const to = from + chunk - 1n < latest ? from + chunk - 1n : latest;
    const found = (await pub.getLogs({ address: contract, events, fromBlock: from, toBlock: to }))
      .find(log => log.args.escrowId.toLowerCase() === escrowId.toLowerCase());
    if (found) return found.eventName === 'Released' ? 'released' : 'refunded';
  }
  insist(false, 'escrow ' + escrowId + ' is settled but its settlement event was not found');
}
