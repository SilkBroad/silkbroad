// A review is an ordinary paid job: its input is a prior job's signed request, output and seller receipt,
// its output is a signed attestation (verification.mjs). The reviewer is paid like any seller; no fee split.
import { buyService } from './buyer.mjs';
import { MAX_CHUNK, MAX_OUTPUT } from './inference.mjs';
import { canonical, encode, insist, integer, keys, MAX_MESSAGE, publicKey, string } from './protocol.mjs';
import { attestOutput, checkAttestation, METHOD } from './verification.mjs';

export const REVIEW_SERVICE = 'review/attestation-v1';
// Room for the job envelope around the review input.
const MAX_REVIEW_INPUT = MAX_MESSAGE - 1024;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// Escrow terms a review input may carry (spec payment.md "Verdict"); the verdict signer checks addresses and chain.
function checkEscrowInput(escrow) {
  keys(escrow, 'chainId', 'contract', 'token', 'buyer', 'seller', 'value', 'deadline');
  integer(escrow.chainId, 1, Number.MAX_SAFE_INTEGER, 'escrow chain id');
  for (const name of ['contract', 'token', 'buyer', 'seller']) insist(typeof escrow[name] === 'string' && ADDRESS.test(escrow[name]), 'invalid escrow ' + name);
  integer(escrow.value, 1, Number.MAX_SAFE_INTEGER, 'escrow value');
  integer(escrow.deadline, 1, Number.MAX_SAFE_INTEGER, 'escrow deadline');
}

function attest(key, input, verdicts) {
  const { escrow, ...rest } = input;
  if (escrow !== undefined) {
    insist(verdicts, 'this reviewer signs no escrow verdicts');
    checkEscrowInput(escrow);
    verdicts.check(escrow);
  }
  input = rest;
  keys(input, 'seller', 'receipt', 'request', 'output');
  publicKey(input.seller);
  string(input.output, 1, MAX_OUTPUT, 'reviewed output');
  return attestOutput({
    verifierKey: key, seller: input.seller, receipt: input.receipt, request: input.request,
    output: Buffer.from(input.output, 'utf8'),
  });
}

// Demo reviewer: the built-in json-object-v1 check. validate() runs the whole check, so a review
// that cannot bind (wrong receipt, request or output) is refused before any payment.
// verdicts (#48, from integration/testnet-payment): { address, check(escrow), sign({ escrow, jobId, pass }) }. The offer
// then names details.verdictSigner, and a review input with escrow terms gets { attestation, escrowId, verdict } back:
// an EIP-712 verdict that releases (pass) or refunds (fail) the escrow of exactly the reviewed job.
export function reviewService(key, { verdicts } = {}) {
  return Object.freeze({
    id: REVIEW_SERVICE,
    details: Object.freeze({ method: METHOD, ...(verdicts ? { verdictSigner: verdicts.address } : {}) }),
    validate(input) { attest(key, input, verdicts); },
    async *stream(input, signal) {
      const attestation = attest(key, input, verdicts);
      const text = canonical(input.escrow === undefined ? attestation : { attestation, ...await verdicts.sign({
        escrow: input.escrow, jobId: attestation.body.requestHash, pass: attestation.body.passes }) });
      for (let i = 0; i < text.length; i += MAX_CHUNK) {
        signal.throwIfAborted();
        yield text.slice(i, i + MAX_CHUNK);
      }
    },
  });
}

// escrow (#48): { chainId, contract, token, buyer, seller, value, deadline } of the reviewed job's review escrow.
export function reviewInput({ job, output, receipt, escrow }) {
  const input = { seller: receipt.publicKey, receipt, request: job, output, ...(escrow === undefined ? {} : { escrow }) };
  insist(encode(input).length <= MAX_REVIEW_INPUT, 'output too large to review in one job');
  return input;
}

// Buys one review of a finished job from a pinned reviewer and checks the attestation it returns.
// p2p (#195): the integration/peer-transport module; the review then goes over the libp2p route the reviewer signed
// into its offer, and over HTTP when there is none, it is unreachable, or the input is too big to send inline.
// escrow (#48): the reviewed job's escrow terms; the reviewer then also returns { escrowId, verdict }, given back as
// escrowVerdict for the buyer to check (integration/testnet-payment) and submit on chain.
export async function buyReview({ job, output, receipt, reviewers, p2p, escrow, ...args }) {
  const input = reviewInput({ job, output, receipt, escrow });
  const target = { service: REVIEW_SERVICE, method: METHOD };
  const viaRoute = p2p ? await p2p.buyOverPeerTransport({ ...args, peers: reviewers, input, target }) : undefined;
  const result = viaRoute ?? await buyService({ ...args, peers: reviewers, input, target, label: 'review' });
  const parsed = JSON.parse(result.output);
  if (escrow !== undefined) insist(parsed && typeof parsed === 'object' && parsed.attestation !== undefined, 'reviewer returned no escrow verdict');
  const attestation = escrow === undefined ? parsed : parsed.attestation;
  const verdict = checkAttestation({ verifier: result.receipt.publicKey, seller: input.seller, receipt, attestation });
  return { attestation, verdict, reviewReceipt: result.receipt, reviewJob: result.job, ...(viaRoute ? { route: viaRoute.route } : {}),
    ...(escrow === undefined ? {} : { escrowVerdict: { escrowId: parsed.escrowId, verdict: parsed.verdict, pass: attestation.body.passes } }) };
}
