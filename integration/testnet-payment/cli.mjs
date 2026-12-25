// CLI glue for `serve --pay` and `buy --pay`, loaded by src/cli.mjs only when --pay is given,
// so the root package stays dependency-free. Test networks and our own test token by default; Base mainnet USDC
// only with an explicit --pay-mainnet, and never for review escrows.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, getAddress, http, recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { insist } from '../../src/protocol.mjs';
import { escrowIdOf, escrowTerms, PaymentJournal, typedVerdict } from './exact.mjs';
import { chainClients, settler } from './settle.mjs';
import { collectSplit, splitAddress } from './split.mjs';
import { escrowOutcome, readVerdict, settleEscrow } from './escrow.mjs';
import { buyerEscrowPayment, buyerMeteredPayment, buyerPayment, fileCredit, paymentDetails, sellerMeteredPayment, sellerPayment } from './wire.mjs';

// `silkbroad wallet --out FILE`: a new EVM key file (mode 0600, never overwritten); returns only its address.
export function newWallet(out) {
  const key = generatePrivateKey();
  writeFileSync(out, key + '\n', { flag: 'wx', mode: 0o600 });
  return privateKeyToAccount(key).address;
}

// EIP-712 domains of tokens we allow. mainnet: true moves real money and needs --pay-mainnet.
export const NETWORKS = {
  'base-sepolia': {
    chainId: 84532,
    tokens: {
      [getAddress('0x4ed1ff679e295d36af42a40087878bce203062ac')]: { name: 'SilkBroad Test Dollar', version: '2' },
      // Same test token with transfer(), so a review escrow can pay it out (SilkBroad/contracts docs/DEPLOYMENTS.md).
      [getAddress('0x7c2c473fe8587491e8c1acb74c30bb9ed022e620')]: { name: 'SilkBroad Test Dollar', version: '2' },
      // Same again with approve/transferFrom, which a channel split needs to pay out (split.mjs).
      [getAddress('0xb609e99255dfebefcc68ef19c065c027d5cc9183')]: { name: 'SilkBroad Test Dollar', version: '2' },
    },
  },
  // Base mainnet, Circle USDC (6 decimals, so 1000 atoms per credit = $0.001). The domain is the one x402 uses;
  // a seller with --pay-rpc checks it against the token's name() and version() before submitting anything.
  base: {
    chainId: 8453,
    mainnet: true,
    tokens: {
      [getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')]: { name: 'USD Coin', version: '2' },
    },
  },
};
const testChains = new Set(Object.values(NETWORKS).filter(net => !net.mainnet).map(net => net.chainId));
const testNames = Object.keys(NETWORKS).filter(name => !NETWORKS[name].mainnet).join(', ');
export const ATOMS_PER_CREDIT = 1000;
export const DEFAULT_MAX_DEPOSIT = 1_000_000;

// mainnet must be true to use a network that moves real money (`--pay-mainnet`).
export function resolve(network, token, mainnet = false) {
  const net = Object.hasOwn(NETWORKS, network) ? NETWORKS[network] : undefined;
  insist(net, '--pay supports only: ' + Object.keys(NETWORKS).join(', '));
  insist(!net.mainnet || mainnet === true, '--pay ' + network + ' moves real USDC on mainnet: add --pay-mainnet to confirm');
  insist(net.mainnet || mainnet !== true, '--pay-mainnet is only for a mainnet --pay network');
  const address = getAddress(String(token).toLowerCase());
  const domain = net.tokens[address];
  insist(domain, '--pay-token must be one of the tokens allowed on ' + network + ': ' + Object.keys(net.tokens).join(', '));
  return { chainId: net.chainId, token: address, mainnet: Boolean(net.mainnet), ...domain };
}
function account(walletFile) {
  return privateKeyToAccount(readFileSync(walletFile, 'utf8').trim());
}

// The seller's payTo: its own wallet, or with channel { address, bps } the payment split of that sales channel
// (split.mjs). There is no channel fee today, so mainnet refuses one.
function payee(seller, channel, real) {
  if (channel === undefined) return seller.address;
  insist(!real, '--channel only on test networks: ' + testNames + ' (no channel charges a fee today)');
  return splitAddress({ seller: seller.address, channel: channel.address, bps: channel.bps });
}

// `silkbroad channel-split`: the split address of { seller, channel, bps }; with rpc and a gas wallet, also pays out
// what it holds. Test networks only.
export async function channelSplit({ terms, network, token, walletFile, rpc, minAtoms }) {
  if (rpc === undefined) return { ...terms, split: splitAddress(terms) };
  const { chainId, token: address } = resolve(network, token);
  const sender = account(walletFile);
  const { pub, wallet } = chainClients({ chainId, rpc, account: sender });
  insist(await pub.getChainId() === chainId, 'RPC reports a different chain');
  return collectSplit({ terms, token: address, pub, wallet, account: sender, minAtoms });
}

// Seller: offer carries the payment terms; each paid job is verified and journaled before it runs.
// With rpc, delivered jobs are submitted on chain and finalized in the background (see settle.mjs).
// prepayJobs K lets a buyer prepay up to K jobs in one authorization (one on-chain transfer, #66).
// metered: the node's offer is metered (--per), so its hook takes deposits of up to maxDeposit atoms (#104).
// tunnelHook always takes deposits: paid byte tunnels are metered (#106). Both share the one journal.
// escrow { contract, reviewers, maxSeconds }: the offer also takes review escrow payments (#48); settlement opens them.
export function servePayment({ network, token, walletFile, journalFile, rpc, rpc2, log, prepayJobs, metered = false, maxDeposit = DEFAULT_MAX_DEPOSIT, escrow, mainnet, settleFirst = false, channel }) {
  const { chainId, token: address, name, version, mainnet: real } = resolve(network, token, mainnet);
  const seller = account(walletFile);
  insist(!metered || escrow === undefined, '--escrow is for fixed-price offers');
  insist(!real || escrow === undefined, '--escrow only on test networks: ' + testNames);
  insist(channel === undefined || (!settleFirst && escrow === undefined),
    '--channel is for plain payments: a resale pays its upstream from the seller wallet, and an escrow has its own payout');
  const payTo = payee(seller, channel, real);
  const details = paymentDetails({ chainId, token: address, name, version, payTo, atomsPerCredit: ATOMS_PER_CREDIT, prepayJobs, escrow });
  insist(!settleFirst || (rpc !== undefined && !metered && prepayJobs === undefined && escrow === undefined),
    'settling before the job (resale) needs --pay-rpc and one plain payment per job: no --per, --pay-batch or --escrow');
  const journal = new PaymentJournal(journalFile);
  insist(rpc !== undefined || rpc2 === undefined, '--pay-rpc2 needs --pay-rpc');
  const settle = rpc === undefined ? undefined :
    settler({ journal, account: seller, payee: payTo, chainId, token: address, log, ...(real ? { domain: { name, version } } : {}), ...chainClients({ chainId, rpc, rpc2, account: seller }) });
  const deposits = sellerMeteredPayment({ details: paymentDetails({ chainId, token: address, name, version, payTo,
    atomsPerCredit: ATOMS_PER_CREDIT, maxDeposit }), journal });
  insist(!metered || prepayJobs === undefined, '--pay-batch is for fixed-price offers; metered offers take deposits');
  const hook = metered ? deposits : sellerPayment({ details, journal });
  return { hook: settleFirst ? settledFirst(hook, settle, log) : hook, tunnelHook: deposits, journal, payTo: details.payTo, settle };
}

// Resale without float: the buyer's payment lands in our wallet before the job runs, so an upstream we pay
// per call is paid from the buyer's money, never from our own. A job that then fails is refunded in full.
export function settledFirst(hook, settle, log = () => {}) {
  return {
    details: hook.details,
    async authorize(args) {
      const result = await hook.authorize(args);
      try { await settle.settleNow(args.jobId); } catch (error) {
        await hook.released?.({ jobId: args.jobId });
        throw new Error('payment could not be settled before the job: ' + String(error.shortMessage ?? error.message));
      }
      return result;
    },
    async delivered(args) { await hook.delivered(args); settle.delivered(args.jobId); },
    async released({ jobId }) {
      await hook.released?.({ jobId });
      void settle.refund(jobId).catch(error => log('payment-error', { jobId, error: 'refund failed: ' + String(error.shortMessage ?? error.message) }));
    },
  };
}

// Buyer: signs one authorization per job, never above maxAtoms per job. With batch n and a credit file,
// prepays up to n jobs at once where the offer allows it and spends that credit on later runs.
// With deposit (atoms), pays metered offers instead: one deposit covers jobs until its balance is below one unit.
export function buyPayment({ network, token, walletFile, maxAtoms, batch, creditFile, deposit, mainnet }) {
  const { chainId, token: address } = resolve(network, token, mainnet);
  if (deposit !== undefined) {
    insist(batch === undefined, '--pay-batch is for fixed-price offers; metered offers take --pay-deposit');
    return buyerMeteredPayment({ account: account(walletFile), chainId, token: address, deposit,
      ...(creditFile === undefined ? {} : { credit: fileCredit(creditFile, { existsSync, readFileSync, writeFileSync }) }) });
  }
  insist((batch === undefined) === (creditFile === undefined), '--pay-batch and --pay-credit go together');
  return buyerPayment({ account: account(walletFile), chainId, token: address, maxAtoms, batch,
    credit: creditFile === undefined ? undefined : fileCredit(creditFile, { existsSync, readFileSync, writeFileSync }) });
}

// Buyer with a review escrow (#48): `pay` pays the reviewed job into the seller's ReviewEscrow for reviewer (an EVM
// address the seller lists) with a deadline `seconds` from now; `review` pays the review job itself as a plain job.
// escrow() is the terms of the last escrow paid, for the review input; checkVerdict() checks what the reviewer returned.
export function buyEscrowPayment({ network, token, walletFile, maxAtoms, reviewer, seconds, mainnet }) {
  const { chainId, token: address, mainnet: real } = resolve(network, token, mainnet);
  insist(!real, '--escrow-reviewer only on test networks: ' + testNames);
  const buyer = account(walletFile);
  let last;
  const pay = buyerEscrowPayment({ account: buyer, chainId, token: address, maxAtoms, reviewer: getAddress(reviewer.toLowerCase()), seconds,
    onEscrow: terms => { last = terms; } });
  return {
    pay,
    review: buyerPayment({ account: buyer, chainId, token: address, maxAtoms }),
    escrow: () => last,
    // The verdict must be the listed reviewer's signature over exactly this job's escrow id; returns what settle needs.
    async checkVerdict({ escrow, jobId, escrowId, verdict, pass }) {
      const expected = escrowIdOf(escrowTerms({ token: escrow.token, buyer: escrow.buyer, seller: escrow.seller,
        reviewer: getAddress(reviewer.toLowerCase()), value: escrow.value, deadline: escrow.deadline, jobId }));
      insist(escrowId === expected, 'reviewer returned a verdict for another escrow');
      insist(typeof verdict === 'string' && /^0x[0-9a-f]{130}$/i.test(verdict), 'reviewer returned no verdict signature');
      const signer = await recoverTypedDataAddress({ ...typedVerdict({ chainId: escrow.chainId, contract: escrow.contract, escrowId, pass }),
        signature: verdict });
      insist(signer === getAddress(reviewer.toLowerCase()), 'verdict is not signed by the escrow reviewer');
      return { chainId: escrow.chainId, contract: escrow.contract, escrowId, pass, verdict, deadline: escrow.deadline };
    },
    // #212: what escrow-settle --refund-expired needs when no verdict came back: the escrow id of this job's escrow.
    refundTicket({ escrow, jobId }) {
      const escrowId = escrowIdOf(escrowTerms({ token: escrow.token, buyer: escrow.buyer, seller: escrow.seller,
        reviewer: getAddress(reviewer.toLowerCase()), value: escrow.value, deadline: escrow.deadline, jobId }));
      return { chainId: escrow.chainId, contract: escrow.contract, escrowId, deadline: escrow.deadline };
    },
  };
}

// Reviewer: signs escrow verdicts (#48) with walletFile for `serve --review-service --verdict-key FILE`. Only for the
// test networks above; the escrow id is computed here with reviewer = this key and jobId = the reviewed job, so a
// verdict can only ever settle the escrow of the job it reviewed.
// settleRpc URL (#207): the reviewer also submits each verdict it signs to the escrow itself (its key pays the gas), in
// the background once the seller opens the escrow, so a seller whose job passed never depends on the buyer to settle.
// clients(chainId) -> { pub, wallet } is for tests; log(status, fields) reports each submission.
export function verdictSigner({ walletFile, settleRpc, clients, log = () => {} }) {
  const reviewer = account(walletFile);
  const clientsFor = clients ?? (chainId => chainClients({ chainId, rpc: settleRpc, account: reviewer }));
  const submitting = new Set();
  const submit = verdict => {
    const { pub, wallet } = clientsFor(verdict.chainId);
    const waitSeconds = Math.max(0, Math.ceil(verdict.deadline - Date.now() / 1000));
    const run = settleEscrow({ verdict, pub, wallet, account: reviewer, waitSeconds, log })
      .then(r => log(r.status, r), err => log('escrow-settle-failed', { escrowId: verdict.escrowId, error: err.message }))
      .finally(() => submitting.delete(run));
    submitting.add(run);
  };
  return Object.freeze({
    // Resolves once every background settlement started so far has finished (tests, shutdown).
    settled: () => Promise.all([...submitting]),
    address: reviewer.address,
    check(escrow) {
      insist(testChains.has(escrow.chainId), 'escrow verdicts only on test networks: ' + testNames);
      for (const name of ['contract', 'token', 'buyer', 'seller']) getAddress(escrow[name].toLowerCase());
    },
    async sign({ escrow, jobId, pass }) {
      this.check(escrow);
      const escrowId = escrowIdOf(escrowTerms({ token: escrow.token, buyer: escrow.buyer, seller: escrow.seller,
        reviewer: reviewer.address, value: escrow.value, deadline: escrow.deadline, jobId }));
      const verdict = await reviewer.signTypedData(typedVerdict({ chainId: escrow.chainId, contract: escrow.contract, escrowId, pass }));
      if (settleRpc !== undefined || clients !== undefined) submit({ chainId: escrow.chainId, contract: getAddress(escrow.contract.toLowerCase()),
        escrowId, pass, verdict, deadline: Number(escrow.deadline) });
      return { escrowId, verdict };
    },
  });
}

// `escrow-settle --verdict FILE` (#48): submits a saved verdict (or refundExpired after the deadline) with walletFile
// paying the gas. Test networks only.
export async function escrowSettle({ verdictFile, walletFile, rpc, refund, waitSeconds, log }) {
  const verdict = readVerdict(readFileSync(verdictFile, 'utf8'), { refund });
  insist(testChains.has(verdict.chainId), 'escrow-settle only on test networks: ' + testNames);
  const sender = account(walletFile);
  const { pub, wallet } = chainClients({ chainId: verdict.chainId, rpc, account: sender });
  return settleEscrow({ verdict, pub, wallet, account: sender, refund, waitSeconds, log });
}

// `earnings --pay-rpc URL` (#209): job id -> on-chain outcome of each escrow on the RPC's chain (escrows of other
// chains are left out, so they stay inEscrow). Read-only. pub (a viem public client) is for tests.
export async function escrowOutcomes({ escrows, rpc, pub = createPublicClient({ transport: http(rpc) }) }) {
  const outcomes = new Map();
  if (escrows.length === 0) return outcomes;
  const chainId = await pub.getChainId();
  for (const e of escrows) {
    if (e.chainId !== chainId) continue;
    outcomes.set(e.jobId, await escrowOutcome({ pub, contract: getAddress(e.contract.toLowerCase()), escrowId: e.escrowId,
      fromBlock: e.blockNumber ?? 0 }));
  }
  return outcomes;
}

// `silkbroad x402`: a plain x402 HTTP endpoint in front of one connector, priced at `atoms` per call.
// With rpc, the payer's balance is checked before each job and delivered calls are settled on chain in the background.
export async function serveX402({ network, token, walletFile, journalFile, rpc, rpc2, mainnet, connector, atoms, bind, resourceUrl, description, inputSchema, outputSchema, inputExample, facilitator, channel, log }) {
  const { chainId, token: address, name, version, mainnet: real } = resolve(network, token, mainnet);
  const seller = account(walletFile);
  const payTo = payee(seller, channel, real);
  const journal = new PaymentJournal(journalFile);
  insist(rpc !== undefined || rpc2 === undefined, '--pay-rpc2 needs --pay-rpc');
  const clients = rpc === undefined ? undefined : chainClients({ chainId, rpc, rpc2, account: seller });
  // With a facilitator it submits the payments; the settler only follows them to finality (when --pay-rpc is given).
  const settle = clients && settler({ journal, account: seller, payee: payTo, chainId, token: address, log,
    ...(real ? { domain: { name, version } } : {}), ...clients });
  const { startX402 } = await import('./x402.mjs');
  const { facilitatorFrom } = await import('./facilitator.mjs');
  const server = await startX402({ bind, connector, journal, resourceUrl, description, inputSchema, outputSchema, inputExample,
    facilitator: facilitatorFrom(facilitator), pub: clients?.pub, log,
    terms: { chainId, token: address, name, version, payTo, atoms } });
  return { ...server, payTo, journal, settle };
}
