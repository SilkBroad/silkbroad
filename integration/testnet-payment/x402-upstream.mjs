// Resell an existing x402 endpoint as a SilkBroad offer (#280: fill SilkBroad with existing x402 supply).
// payX402 is a small x402 client for the "exact" EVM scheme: POST (or GET), read the 402 requirements, sign an EIP-3009
// TransferWithAuthorization for one acceptable option, retry with PAYMENT-SIGNATURE. x402UpstreamConnector wraps it
// in the connector contract, so `serve --resell-x402 URL` sells the upstream per call. The seller's wallet pays the
// upstream; the per-call cap bounds what one job can cost, and the node refuses an offer priced below that cap.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { insist } from '../../src/protocol.mjs';
import { typedAuthorization } from './exact.mjs';

// Base mainnet and Base Sepolia only, the chains this node settles on.
export const X402_NETWORKS = Object.freeze(['eip155:8453', 'eip155:84532']);
const V1_NAMES = { base: 'eip155:8453', 'base-sepolia': 'eip155:84532' };
const MAX_REQUIRED = 16 * 1024;
const MAX_RESPONSE = 1024 * 1024;
const MAX_WINDOW = 3600;
const TIMEOUT_MS = 120_000;

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64');
function unb64(text) {
  insist(typeof text === 'string' && text.length <= MAX_REQUIRED, 'upstream PAYMENT-REQUIRED header missing or too large');
  try { return JSON.parse(Buffer.from(text, 'base64').toString('utf8')); } catch { insist(false, 'upstream PAYMENT-REQUIRED is not base64 JSON'); }
}

async function readJson(response, limit) {
  const text = await response.text();
  insist(Buffer.byteLength(text) <= limit, 'upstream answer over ' + limit + ' bytes');
  try { return JSON.parse(text); } catch { return text; }
}

// Picks the cheapest option we can pay: scheme exact, an allowed network and asset, amount within maxAtoms.
export function chooseRequirement(required, { maxAtoms, networks = X402_NETWORKS, assets } = {}) {
  insist(required && typeof required === 'object' && Array.isArray(required.accepts), 'upstream 402 has no accepts list');
  const allowed = assets && new Set(assets.map(a => getAddress(a.toLowerCase())));
  const usable = [];
  for (const a of required.accepts.slice(0, 16)) {
    if (!a || typeof a !== 'object' || a.scheme !== 'exact') continue;
    const network = V1_NAMES[a.network] ?? a.network;
    if (!networks.includes(network)) continue;
    const amount = a.amount ?? a.maxAmountRequired;
    if (typeof amount !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amount) || Number(amount) > maxAtoms) continue;
    if (typeof a.asset !== 'string' || typeof a.payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(a.asset) || !/^0x[0-9a-fA-F]{40}$/.test(a.payTo)) continue;
    const asset = getAddress(a.asset.toLowerCase());
    if (allowed && !allowed.has(asset)) continue;
    if (typeof a.extra?.name !== 'string' || typeof a.extra?.version !== 'string') continue;
    usable.push({ accepted: a, network, chainId: Number(network.split(':')[1]), atoms: Number(amount), asset,
      payTo: getAddress(a.payTo.toLowerCase()), name: a.extra.name, version: a.extra.version,
      seconds: Math.min(Number(a.maxTimeoutSeconds) || 60, MAX_WINDOW) });
  }
  insist(usable.length > 0, 'upstream asks for no payment we accept (exact, ' + networks.join(' or ') + ', at most ' + maxAtoms + ' atoms)');
  return usable.sort((x, y) => x.atoms - y.atoms)[0];
}

// GET endpoints (most of the x402 discovery list) take their input as query parameters: a flat object of strings,
// numbers and booleans, added to any query the URL already has.
export function queryUrl(url, input) {
  insist(input && typeof input === 'object' && !Array.isArray(input), 'input must be a JSON object');
  const target = new URL(url);
  for (const [key, value] of Object.entries(input)) {
    insist(['string', 'number', 'boolean'].includes(typeof value), 'GET input values must be strings, numbers or booleans (' + key + ' is not)');
    target.searchParams.set(key, String(value));
  }
  insist(target.href.length <= 8192, 'GET input makes the upstream URL over 8192 characters');
  return target.href;
}

// One paid call. Returns { status, output, paid: { atoms, payTo, network, asset } | undefined, receipt }.
export async function payX402({ url, body, method = 'POST', account, maxAtoms, networks, assets, fetch: fetchImpl = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000), signal }) {
  insist(Number.isSafeInteger(maxAtoms) && maxAtoms > 0, 'x402 per-call cap must be a positive integer');
  insist(method === 'POST' || method === 'GET', 'x402 method must be POST or GET');
  const get = method === 'GET';
  const target = get ? queryUrl(url, body ?? {}) : url;
  const post = headers => fetchImpl(target, { method, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    headers: get ? { accept: 'application/json', ...headers } : { 'content-type': 'application/json', accept: 'application/json', ...headers },
    ...(get ? {} : { body: JSON.stringify(body) }) });
  const first = await post({});
  if (first.status !== 402) {
    const output = await readJson(first, MAX_RESPONSE);
    insist(first.ok, 'upstream answered HTTP ' + first.status);
    return { status: first.status, output, paid: undefined };
  }
  const header = first.headers.get('payment-required');
  const required = header ? unb64(header) : await readJson(first, MAX_REQUIRED);
  if (header) await first.body?.cancel().catch(() => {});
  const pick = chooseRequirement(required, { maxAtoms, networks, assets });
  const nonce = '0x' + randomBytes(32).toString('hex');
  const validAfter = now() - 60, validBefore = now() + pick.seconds;
  const signature = await account.signTypedData(typedAuthorization({ chainId: pick.chainId, token: pick.asset, name: pick.name,
    version: pick.version, from: account.address, to: pick.payTo, atoms: pick.atoms, validAfter, validBefore, nonce }));
  const authorization = { from: account.address, to: pick.payTo, value: String(pick.atoms), validAfter: String(validAfter),
    validBefore: String(validBefore), nonce };
  const v1 = required.x402Version === 1;
  const headers = v1
    ? { 'x-payment': b64({ x402Version: 1, scheme: 'exact', network: pick.accepted.network, payload: { signature, authorization } }) }
    : { 'payment-signature': b64({ x402Version: 2, ...(required.resource ? { resource: required.resource } : {}), accepted: pick.accepted,
      payload: { signature, authorization } }) };
  const paid = await post(headers);
  const output = await readJson(paid, MAX_RESPONSE);
  insist(paid.ok, 'upstream refused the paid call: HTTP ' + paid.status + (output?.error ? ' (' + String(output.error).slice(0, 200) + ')' : ''));
  const receiptHeader = paid.headers.get('payment-response') ?? paid.headers.get('x-payment-response');
  let receipt;
  try { receipt = receiptHeader ? JSON.parse(Buffer.from(receiptHeader, 'base64').toString('utf8')) : undefined; } catch { receipt = undefined; }
  return { status: paid.status, output, receipt, paid: { atoms: pick.atoms, payTo: pick.payTo, network: pick.network, asset: pick.asset } };
}

// A connector that sells one x402 endpoint: the job input (a JSON object) is the upstream request body (POST) or its
// query parameters (GET), the output
// is the upstream answer. Where the supply comes from stays the seller's business, so the URL is not advertised.
export function x402UpstreamConnector({ url, method = 'POST', service, account, maxAtoms, networks, assets, fetch, log = () => {} }) {
  let parsed;
  try { parsed = new URL(url); } catch { insist(false, '--resell-x402 needs an absolute https URL'); }
  insist(parsed.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), '--resell-x402 needs an https URL');
  insist(Number.isSafeInteger(maxAtoms) && maxAtoms > 0, '--resell-max must be a positive whole number of atoms');
  insist(method === 'POST' || method === 'GET', '--resell-method must be POST or GET');
  return {
    service,
    validate(input) {
      insist(input && typeof input === 'object' && !Array.isArray(input), 'input must be a JSON object (the upstream request body)');
      if (method === 'GET') queryUrl(parsed.href, input);
    },
    async *run(input, { signal } = {}) {
      const result = await payX402({ url: parsed.href, body: input, method, account, maxAtoms, networks, assets, fetch, signal });
      log('x402-upstream-paid', { service, atoms: result.paid?.atoms ?? 0, payTo: result.paid?.payTo });
      // Our own x402 endpoints wrap the answer as { service, output }; pass the inner output on.
      const out = result.output && typeof result.output === 'object' && 'output' in result.output && 'service' in result.output
        ? result.output.output : result.output;
      yield typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}

// The CLI's entry point: the paying wallet comes from a key file that never leaves the seller host.
export function resaleConnector({ walletFile, ...options }) {
  return x402UpstreamConnector({ ...options, account: privateKeyToAccount(readFileSync(walletFile, 'utf8').trim()) });
}
