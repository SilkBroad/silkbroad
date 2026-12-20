import { MAX_OUTPUT_FRAMES } from './inference.mjs';
import { MAX_OUTPUT_CEILING } from './limits.mjs';
import {
  digest, envelopeID, insist, integer, keys, MAX_CREDITS, publicID, publicKey,
  sha256, sign, verify,
} from './protocol.mjs';
import { PAID_SETTLEMENT } from './transport.mjs';
import { checkUsageShape, receiptKeys } from './metering.mjs';

// Built-in demo method: the exact output bytes decode as a JSON object.
export const METHOD = 'json-object-v1';
const METHOD_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const SIMULATED = 'local-simulation-only';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// paid: also accept receipts of paid jobs. The settlement journal keeps the default (simulated only).
export function checkReceipt(receipt, seller, { paid = false } = {}) {
  publicKey(seller); // An explicit pin is required, not just any valid signature.
  const body = verify(receipt, 'receipt', seller);
  keys(body, ...receiptKeys(body));
  if (body.usage !== undefined) checkUsageShape(body.usage);
  insist(body.settlement === SIMULATED || (paid && body.settlement === PAID_SETTLEMENT),
    paid ? 'unsupported receipt settlement' : 'only simulated receipts are supported');
  digest(body.requestHash, 'request hash');
  digest(body.outputHash, 'output hash');
  integer(body.seq, 1, MAX_OUTPUT_FRAMES, 'receipt sequence');
  integer(body.simulatedCharged, 0, MAX_CREDITS, 'simulated charge');
  return body;
}

function jsonObject(output) {
  try {
    const value = JSON.parse(utf8.decode(output));
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch { return false; }
}

function checkVerdict({ method, passes, score, evidence }) {
  insist(typeof method === 'string' && METHOD_ID.test(method), 'invalid method id');
  insist(typeof passes === 'boolean', 'verdict must be pass or fail');
  insist(score === null || (Number.isSafeInteger(score) && score >= 0 && score <= 100), 'score must be 0-100');
  if (evidence !== null) digest(evidence, 'evidence hash');
}

// The reviewer sees the buyer's signed job (request), the output and the seller's receipt, and
// signs only if all three bind together. Any method id is allowed; only json-object-v1 computes its verdict here.
export function attestOutput({
  verifierKey, seller, receipt, request, output, method = METHOD, passes, score = null, evidence = null,
}) {
  const body = checkReceipt(receipt, seller, { paid: true });
  insist(publicID(verifierKey) !== seller, 'seller cannot attest its own result');
  const job = verify(request, 'job');
  insist(envelopeID(request) === body.requestHash, 'request does not match receipt');
  insist(job.seller === seller, 'request names a different seller');
  insist(Buffer.isBuffer(output) && output.length > 0 && output.length <= MAX_OUTPUT_CEILING, 'invalid output size');
  insist(sha256(output) === body.outputHash, 'output does not match receipt');
  if (method === METHOD) {
    insist(passes === undefined, 'json-object-v1 computes its own verdict');
    passes = jsonObject(output);
  }
  checkVerdict({ method, passes, score, evidence });
  return sign('attestation', {
    receiptId: envelopeID(receipt), seller, requestHash: body.requestHash, outputHash: body.outputHash,
    method, passes, score, evidence,
  }, verifierKey);
}

export function checkAttestation({ verifier, seller, receipt, attestation }) {
  const receiptBody = checkReceipt(receipt, seller, { paid: true });
  publicKey(verifier);
  insist(verifier !== seller, 'seller cannot attest its own result');
  const body = verify(attestation, 'attestation', verifier);
  keys(body, 'receiptId', 'seller', 'requestHash', 'outputHash', 'method', 'passes', 'score', 'evidence');
  insist(body.receiptId === envelopeID(receipt) && body.seller === seller &&
    body.requestHash === receiptBody.requestHash && body.outputHash === receiptBody.outputHash,
  'attestation is for a different receipt');
  checkVerdict(body);
  return { method: body.method, passes: body.passes, score: body.score, evidence: body.evidence };
}
