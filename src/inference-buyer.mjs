/**
 * Private inference buyer, pinned protocol head: 8fba9e3908f7706421b9185a25d92dd3f3722ac1.
 *
 * Integration:
 *   const catalog = createInferenceCatalog({
 *     offers, peers, key, budget, service: CHAT_SERVICE, modelDigest: weightsSha256
 *   });
 *   const result = await buyInference({catalog,model,messages,maxTokens,maxPrice,sellerKey});
 * offers are signed listings; peers are explicit {id,origin,certificate?} pins.
 * key is an EXISTING caller-supplied signing KeyObject; no key management,
 * listeners, discovery, provider credentials, wallet or real-funds authority.
 *
 * CHAT_SERVICE = inference/chat-v1, silkbroad-chat-completions/v1:
 * exact wire input {model,messages,maxTokens}; 1-8 alternating messages, optional
 * first system, last user, content 1-3000 UTF-8 bytes, total <=4500, maxTokens
 * 1-128, no model-control tokens. Output is the service's canonical non-streaming
 * chat.completion JSON, delivered through unchanged signed chunks + receipt.
 * Explicit finite 25000 ms delivery bound + existing verifyJobResponse.
 * Generic requestJob's 5000 ms default is NOT changed.
 *
 * Legacy inference/llama-local-v1 and inference/ollama-v1 remain single-user
 * prompt wrappers, with FIXED native caps 32 / 128, not arbitrary max_tokens.
 * This is a JS adapter + local CLI, NOT an OpenAI HTTP/SDK-compatible server.
 * No tools, images, streaming, sampling controls or token-based billing.
 *
 * Seller key is mandatory; among that seller's eligible offers use price then
 * exact listing ID. Comparison groups bind signed model/revision/weights/
 * quantization/interface/cap claims. Claims and receipts do NOT attest actual
 * weights, honest token counts, answer quality or independent model execution.
 *
 * Reserve full maxPrice before signing/dispatch, serialize this context, release
 * only after verified receipt + supported completion. Any uncertainty/incompatible
 * output retains the entire cap and blocks retries/switches/refresh, even at cap 0.
 * Error evidence retains any verified receipt and exact raw service output.
 * No automatic fallback, retry, reset or reconciliation. Keep one catalog per
 * budget scope; recreating after an uncertain request is NOT recovery.
 * Budget state is process-local simulation, not durable or multi-process authority.
 *
 * CLI: context module exports default catalog (created using this same module).
 *   node src/inference-buyer.mjs --context /private/context.mjs --request /private/request.json
 *   node src/inference-buyer.mjs --example
 * Request file: model/messages/maxTokens/maxPrice/sellerKey only.
 * Keep stdout private: success contains completion + exact request/receipt evidence;
 * exit 3 writes held request evidence and says do not retry. No key-file flag.
 * buildInferenceInput is a pure compatibility-check seam requiring no identity.
 */
import { X509Certificate } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { filterOffers, makeJob, NoEligibleOffer, requestJob, verifyJobResponse } from './buyer.mjs';
import { inferenceTarget, LLAMA_SERVICE, OLLAMA_SERVICE, validatePrompt } from './inference.mjs';
import {
  checkListing, decode, digest, encode, envelopeID, insist, integer, keys, peerOrigin,
  MAX_CREDITS, MAX_MESSAGE, publicID, publicKey, sha256, string,
} from './protocol.mjs';
import { exchange, JOBS, MAX_CATALOG, PUBLIC_CA } from './transport.mjs';

export const CHAT_SERVICE = 'inference/chat-v1';
const contexts = new WeakMap();
const profiles = Object.freeze({
  [CHAT_SERVICE]: Object.freeze({ maxTokens: 128 }),
  [LLAMA_SERVICE]: Object.freeze({ maxTokens: 32, temperature: 0 }),
  [OLLAMA_SERVICE]: Object.freeze({ maxTokens: 128, temperature: 0 }),
});
const MAX_PEERS = 16;
function context(catalog) {
  const state = contexts.get(catalog);
  insist(state, 'expected an inference catalog created by createInferenceCatalog');
  return state;
}
function snapshotOffers(offers) {
  insist(Array.isArray(offers) && offers.length <= 2 * (MAX_PEERS + 1), 'invalid offer snapshot');
  const bytes = encode(offers);
  insist(bytes.length <= MAX_CATALOG, 'oversized offer snapshot');
  const freeze = value => {
    if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
    return value;
  };
  return freeze(decode(bytes, MAX_CATALOG));
}
function ownKeys(value, required, optional = []) {
  insist(value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => required.includes(k) || optional.includes(k)), 'unexpected or missing adapter fields');
}
export function createInferenceCatalog(options) {
  ownKeys(options, ['offers', 'peers', 'key', 'budget', 'service'], ['modelDigest']);
  const { offers, peers, key, budget, service, modelDigest = null } = options;
  insist(Object.hasOwn(profiles, service), 'unsupported inference service');
  integer(budget, 0, MAX_CREDITS, 'process-local simulated budget');
  if (modelDigest !== null) digest(modelDigest, 'expected model digest');
  const buyer = publicID(key); // Uses caller-supplied identity; never generates or loads one.
  insist(Array.isArray(peers) && peers.length > 0 && peers.length <= MAX_PEERS, 'invalid pinned peers');
  const ids = new Set();
  const pinned = peers.map(peer => {
    ownKeys(peer, ['id', 'origin'], ['certificate']);
    publicKey(peer.id); peerOrigin(peer.origin);
    insist(peer.id !== buyer && !ids.has(peer.id), 'duplicate or self peer');
    ids.add(peer.id);
    const encrypted = peer.origin.startsWith('https:');
    insist(encrypted === Object.hasOwn(peer, 'certificate'), 'HTTPS requires a pinned certificate; HTTP accepts none');
    const publicCA = encrypted && peer.certificate === PUBLIC_CA;
    const certificate = encrypted ? (publicCA ? PUBLIC_CA : new X509Certificate(peer.certificate).toString()) : undefined;
    if (encrypted && !publicCA) {
      const host = new URL(peer.origin).hostname, cert = new X509Certificate(certificate);
      insist(/^[\d.]+$/.test(host) ? cert.checkIP(host) : cert.checkHost(host), 'certificate lacks the peer host as subject');
    }
    return { id: peer.id, origin: peer.origin, ...(encrypted ? { certificate } : {}) };
  });
  const catalog = Object.freeze({});
  contexts.set(catalog, { offers: snapshotOffers(offers), peers: pinned, key, buyer, budget,
    service, modelDigest, spent: 0, held: 0, active: false, unconfirmed: false });
  return catalog;
}
export function inferenceBudget(catalog) {
  const state = context(catalog);
  return Object.freeze({ unit: 'simulated-credit/job', budget: state.budget,
    confirmedSimulatedSpend: state.spent, reservedCap: state.held,
    available: state.budget - state.spent - state.held,
    inFlight: state.active, unconfirmed: state.unconfirmed, durable: false });
}
export function refreshInferenceCatalog(catalog, offers) {
  const state = context(catalog);
  insist(!state.active && !state.unconfirmed, 'cannot refresh active or unconfirmed catalog');
  state.offers = snapshotOffers(offers); // Does not reset budget, identity or trust.
}
export function buildInferenceInput({ service, model, messages, maxTokens }) {
  insist(Object.hasOwn(profiles, service), 'unsupported inference service');
  const profile = profiles[service];
  if (service !== CHAT_SERVICE) {
    inferenceTarget(service, model);
    insist(maxTokens === profile.maxTokens, 'maxTokens must equal fixed service cap ' + profile.maxTokens);
    insist(Array.isArray(messages) && messages.length === 1, 'exactly one user message is supported');
    keys(messages[0], 'role', 'content'); insist(messages[0].role === 'user', 'only a single user message is supported');
    const input = { prompt: messages[0].content }; validatePrompt(input); return input;
  }
  string(model, 1, 128, 'chat model');
  integer(maxTokens, 1, 128, 'chat maxTokens');
  insist(Array.isArray(messages) && messages.length >= 1 && messages.length <= 8, 'expected 1-8 chat messages');
  let next = 'user', total = 0;
  for (const [index, message] of messages.entries()) {
    keys(message, 'role', 'content'); string(message.content, 1, 3000, 'chat content');
    insist(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(message.content) && !message.content.includes('<|'),
      'unsupported chat content');
    total += Buffer.byteLength(message.content);
    if (index === 0 && message.role === 'system') continue;
    insist(message.role === next, 'unsupported chat role order');
    next = next === 'user' ? 'assistant' : 'user';
  }
  insist(messages.at(-1).role === 'user' && total <= 4500, 'unsupported chat conversation');
  const input = { model, messages, maxTokens }, bytes = encode(input);
  insist(bytes.length <= 6500, 'oversized chat input');
  return decode(bytes, 6500); // Immutable caller strings and copied message records, not a ChatML rewrite.
}
function chatCompletion(raw, model, maxTokens) {
  const value = decode(Buffer.from(raw), 4096);
  keys(value, 'id', 'object', 'created', 'model', 'choices', 'usage');
  string(value.id, 1, 128, 'completion ID');
  insist(/^chatcmpl-[A-Za-z0-9_-]+$/.test(value.id) && value.object === 'chat.completion' && value.model === model,
    'wrong chat completion identity');
  integer(value.created, 1, Number.MAX_SAFE_INTEGER, 'completion timestamp');
  insist(Array.isArray(value.choices) && value.choices.length === 1, 'expected one chat choice');
  const choice = value.choices[0]; keys(choice, 'index', 'message', 'finish_reason');
  keys(choice.message, 'role', 'content');
  insist(choice.index === 0 && choice.message.role === 'assistant' &&
    ['stop', 'length'].includes(choice.finish_reason), 'unsupported chat choice');
  string(choice.message.content, 0, 4096, 'assistant content');
  keys(value.usage, 'prompt_tokens', 'completion_tokens', 'total_tokens');
  integer(value.usage.prompt_tokens, 1, Number.MAX_SAFE_INTEGER, 'reported prompt tokens');
  integer(value.usage.completion_tokens, 0, maxTokens, 'reported completion tokens');
  integer(value.usage.total_tokens, 1, Number.MAX_SAFE_INTEGER, 'reported total tokens');
  insist(value.usage.total_tokens === value.usage.prompt_tokens + value.usage.completion_tokens, 'wrong reported usage sum');
  return value; // These are seller-reported fields, not independent token metering or quality proof.
}
function eligible(state, model, maxTokens, maxPrice) {
  integer(maxPrice, 0, MAX_CREDITS, 'price cap');
  const profile = profiles[state.service];
  const chat = state.service === CHAT_SERVICE;
  if (chat) { string(model, 1, 128, 'chat model'); integer(maxTokens, 1, 128, 'chat maxTokens'); }
  else insist(maxTokens === profile.maxTokens, 'maxTokens must equal fixed service cap ' + profile.maxTokens);
  const target = chat ? { service: CHAT_SERVICE, model, interface: 'silkbroad-chat-completions/v1', streaming: false } :
    inferenceTarget(state.service, model);
  if (state.modelDigest !== null) target[chat ? 'weightsSha256' : 'modelDigest'] = state.modelDigest;
  const offers = filterOffers(state.offers, state.peers, maxPrice, target, offer => {
    const details = offer.body.details;
    if ((details.quoteRequired !== undefined && details.quoteRequired !== false) ||
      (details.quoteAcceptanceRequired !== undefined && details.quoteAcceptanceRequired !== false)) return false;
    if (chat) {
      if (details.maxTokens !== 128 || details.maxMessages !== 8 || details.maxMessagesBytes !== 4500 ||
        details.maxConcurrentJobs !== 1 || details.sharedDaemon !== false || details.localTestOnly !== true ||
        details.execution !== 'llama-cpp-loopback' || typeof details.modelRevision !== 'string' ||
        !/^[0-9a-f]{40}$/.test(details.modelRevision) || typeof details.quantization !== 'string' ||
        !/^[A-Za-z0-9_-]{1,32}$/.test(details.quantization)) return false;
      try { digest(details.weightsSha256, 'chat weights digest'); } catch { return false; }
    }
    if (details.maxTokens !== undefined && details.maxTokens !== profile.maxTokens) return false;
    if (!chat && details.temperature !== undefined && details.temperature !== profile.temperature) return false;
    if (details.modelDigest !== undefined) {
      try { digest(details.modelDigest, 'seller model digest'); } catch { return false; }
    }
    if (details.contextTokens !== undefined &&
      (!Number.isSafeInteger(details.contextTokens) || details.contextTokens < 1 || details.contextTokens > 1_000_000)) return false;
    return true;
  });
  offers.sort((a, b) => a.body.terms.price - b.body.terms.price ||
    (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0) ||
    (envelopeID(a) < envelopeID(b) ? -1 : envelopeID(a) > envelopeID(b) ? 1 : 0));
  return { offers, target, profile };
}
function description(offer, profile) {
  const identity = { service: offer.body.service, model: offer.body.details.model,
    execution: offer.body.details.execution,
    modelDigest: offer.body.service === CHAT_SERVICE ? offer.body.details.weightsSha256 : offer.body.details.modelDigest ?? null,
    modelRevision: offer.body.details.modelRevision ?? null, quantization: offer.body.details.quantization ?? null,
    interface: offer.body.details.interface ?? null };
  const comparison = { ...identity, maxTokens: profile.maxTokens, temperature: offer.body.details.temperature ?? profile.temperature ?? null,
    contextTokens: offer.body.details.contextTokens ?? null, unit: offer.body.terms.unit,
    maxMessages: offer.body.details.maxMessages ?? 1, maxMessagesBytes: offer.body.details.maxMessagesBytes ?? 512 };
  return { seller: offer.publicKey, listingId: envelopeID(offer), price: offer.body.terms.price,
    unit: offer.body.terms.unit, expiresAt: offer.body.expiresAt, modelIdentity: identity,
    comparisonKey: sha256(encode(comparison)), identityAuthority: 'seller-signed-claim-not-weight-or-quality-proof' };
}
export function listInferenceOffers(options) {
  keys(options, 'catalog', 'model', 'maxTokens', 'maxPrice');
  const state = context(options.catalog);
  const { offers, profile } = eligible(state, options.model, options.maxTokens, options.maxPrice);
  return offers.map(offer => description(offer, profile));
}
export class UnconfirmedInference extends Error {
  constructor(evidence, budget) {
    super('inference dispatch unconfirmed; cap retained; do not retry or switch sellers');
    this.name = 'UnconfirmedInference';
    this.evidence = evidence; this.budget = budget;
  }
}
export async function buyInference(options) {
  keys(options, 'catalog', 'model', 'messages', 'maxTokens', 'maxPrice', 'sellerKey');
  const { catalog, model, messages, maxTokens, maxPrice, sellerKey } = options;
  const state = context(catalog);
  publicKey(sellerKey);
  insist(state.peers.some(p => p.id === sellerKey), 'sellerKey is not an explicitly pinned peer');
  const input = buildInferenceInput({ service: state.service, model, messages, maxTokens });
  insist(!state.active && !state.unconfirmed, 'buyer context is active or has an unconfirmed job');
  const { offers, profile } = eligible(state, model, maxTokens, maxPrice);
  const offer = offers.find(item => item.publicKey === sellerKey);
  if (!offer) throw new NoEligibleOffer('no current trusted offer for the selected seller/model/cap');
  insist(maxPrice <= state.budget - state.spent - state.held, 'insufficient unreserved simulated budget');
  const peer = state.peers.find(p => p.id === sellerKey);
  state.held += maxPrice; state.active = true;
  let job;
  try { job = makeJob(offer, state.key, maxPrice, input); insist(encode(job).length <= MAX_MESSAGE, 'oversized signed job'); }
  catch (error) { state.held -= maxPrice; state.active = false; throw error; }
  const requestHash = envelopeID(job);
  const evidence = { ...description(offer, profile), offer, request: job, requestHash };
  try {
    // The only dispatch. All failures leave this path; none re-enter selection.
    let result;
    if (state.service === CHAT_SERVICE) {
      checkListing(offer, { peer });
      const response = await exchange(peer.origin, JOBS, { method: 'POST', payload: job,
        certificate: peer.certificate, timeout: 25000 });
      result = await verifyJobResponse(response, peer, offer, job);
    } else result = await requestJob(peer, offer, job);
    evidence.receipt = result.receipt; evidence.receiptHash = envelopeID(result.receipt);
    evidence.serviceOutput = result.output; evidence.receiptVerified = true;
    const completion = state.service === CHAT_SERVICE ? chatCompletion(result.output, model, maxTokens) :
      { id: 'chatcmpl-' + requestHash, object: 'chat.completion', created: job.body.issuedAt, model,
        choices: [{ index: 0, message: { role: 'assistant', content: result.output }, finish_reason: null }], usage: null };
    state.spent += result.receipt.body.simulatedCharged;
    state.held -= maxPrice; state.active = false;
    return { ...evidence, receipt: result.receipt, receiptHash: envelopeID(result.receipt),
      budget: inferenceBudget(catalog),
      completion,
      compatibility: { requestShape: state.service === CHAT_SERVICE ? 'silkbroad-chat-completions/v1' : 'single-user-to-prompt-v1', maxTokens,
        buyerDeliveryTimeoutMs: 25000,
        generationLimitAuthority: state.service === CHAT_SERVICE ? 'signed-chat-input-maxTokens' :
          'fixed-pinned-service-implementation-not-a-per-request-token-control',
        finishReasonAuthority: state.service === CHAT_SERVICE ? 'seller-reported' : 'not-established',
        tokenUsageAuthority: state.service === CHAT_SERVICE ? 'seller-reported-not-independently-metered' : 'not-established',
        modelWeightsEstablished: false, qualityEstablished: false } };
  } catch {
    state.active = false; state.unconfirmed = true;
    throw new UnconfirmedInference(evidence, inferenceBudget(catalog));
  }
}
async function requestFile(path) {
  let total = 0; const chunks = [];
  for await (const b of createReadStream(path)) {
    total += b.length; insist(total <= 8192, 'oversized adapter request'); chunks.push(b);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
}
async function runCLI() {
  let args;
  try { args = parseArgs({ options: { context: { type: 'string' }, request: { type: 'string' },
    help: { type: 'boolean' }, example: { type: 'boolean' } } }).values; } catch { args = null; }
  if (args?.help) console.log('Local non-streaming inference: --context /private/context.mjs --request /private/request.json; --example prints request shape. Chat maxTokens 1-128; native prompt wrappers have fixed caps. No key management, OpenAI HTTP server, retries or real settlement.');
  else if (args?.example) console.log(JSON.stringify({ model: 'qwen2.5-1.5b-instruct-q4_0',
    messages: [{ role: 'user', content: 'A synthetic greeting.' }], maxTokens: 32, maxPrice: 4,
    sellerKey: '<explicitly pinned public seller id>' }));
  else if (!args?.context || !args?.request) { console.error('{"status":"invalid-arguments"}'); process.exitCode = 64; }
  else try {
    const request = await requestFile(args.request);
    keys(request, 'model', 'messages', 'maxTokens', 'maxPrice', 'sellerKey');
    const catalog = (await import(pathToFileURL(resolve(args.context)).href)).default;
    console.log(JSON.stringify(await buyInference({ catalog, ...request })));
  } catch (error) {
    if (error instanceof UnconfirmedInference) console.log(JSON.stringify({
      status: 'unconfirmed-do-not-retry', evidence: error.evidence, budget: error.budget,
    }));
    console.error(JSON.stringify({ status: error instanceof UnconfirmedInference ? 'unconfirmed-do-not-retry' : 'refused' }));
    process.exitCode = error instanceof UnconfirmedInference ? 3 : 2;
  }
}

// Do not await CLI context import during this module's own evaluation: the
// operator context imports createInferenceCatalog from this same module.
if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  runCLI().catch(() => { console.error('{\"status\":\"refused\"}'); process.exitCode = 2; });
}
