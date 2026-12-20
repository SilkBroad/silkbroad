// Plain x402 HTTP endpoint (#280): sells one connector to any x402 client, no SilkBroad client needed.
// Keyless and facilitator-free: the seller checks the buyer's EIP-3009 authorization itself (the x402 "exact"
// EVM scheme), runs the job, and journals the authorization; the same settler as `serve --pay-rpc` submits it
// on chain and pays the gas. With a facilitator (#302, optional) the payment is verified there before the job and
// settled there after it, before the output is sent; the 402 carries the Bazaar discovery extension either way. Speaks x402 v2 (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE) and also
// takes a v1 X-PAYMENT header. A job that fails is never charged: its row stays "signed" and is never submitted.
import { createServer } from 'node:http';
import { getAddress } from 'viem';
import { insist } from '../../src/protocol.mjs';
import { TOKEN_ABI, checkAuthorization } from './exact.mjs';

export const MAX_BODY = 64 * 1024;
export const MAX_OUTPUT = 1024 * 1024;
export const TIMEOUT_SECONDS = 300;
const V1_NETWORKS = { 8453: 'base', 84532: 'base-sepolia' };

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64');
function unb64(text) {
  insist(typeof text === 'string' && text.length <= 8192, 'payment header too large');
  let value;
  try { value = JSON.parse(Buffer.from(text, 'base64').toString('utf8')); } catch { insist(false, 'payment header is not base64 JSON'); }
  insist(value && typeof value === 'object' && !Array.isArray(value), 'payment header must be a JSON object');
  return value;
}
const uint = (v, label) => {
  insist(typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v), 'invalid ' + label);
  return Number(v);
};

// connector: { service, validate(input), run(input, { signal, meter, emit }) } (spawnConnector / connectConnector).
// terms: { chainId, token, name, version, payTo, atoms } of one call. journal: PaymentJournal. pub (optional): a viem
// public client on the same chain; with it the payer's balance and the nonce are checked on chain before the job runs.
// facilitator (optional): facilitatorClient() from facilitator.mjs. inputExample: a sample request body for the Bazaar.
export function x402Handler({ connector, terms, journal, resourceUrl, description, inputSchema, outputSchema, inputExample, facilitator, pub, now = () => Math.floor(Date.now() / 1000), log = () => {} }) {
  insist(connector.delivery === undefined || connector.delivery === 'on-protocol', 'x402 sells connectors that return their output, not ' + connector.delivery);
  insist(Number.isSafeInteger(terms.atoms) && terms.atoms > 0, 'x402 price must be positive');
  const network = 'eip155:' + terms.chainId;
  const payTo = getAddress(terms.payTo);
  const asset = getAddress(terms.token);
  const accepts = { scheme: 'exact', network, amount: String(terms.atoms), asset, payTo, maxTimeoutSeconds: TIMEOUT_SECONDS,
    extra: { name: terms.name, version: terms.version } };
  const resource = { url: resourceUrl, description: description ?? 'SilkBroad ' + connector.service, mimeType: 'application/json' };
  const extensions = { bazaar: bazaarExtension({ inputSchema, inputExample }) };
  const required = error => ({ x402Version: 2, error, resource, accepts: [accepts], extensions });
  // The v1 shape of the same requirements, for a v1 X-PAYMENT payload sent on to a facilitator.
  const acceptsV1 = { scheme: 'exact', network: V1_NETWORKS[terms.chainId], maxAmountRequired: accepts.amount, resource: resourceUrl,
    description: resource.description, mimeType: 'application/json', payTo, maxTimeoutSeconds: TIMEOUT_SECONDS, asset, extra: accepts.extra };
  const openapi = openApiDocument({ service: connector.service, path: new URL(resourceUrl).pathname, description: resource.description,
    atoms: terms.atoms, inputSchema, outputSchema });

  // Returns the authorization fields from a v2 PAYMENT-SIGNATURE or v1 X-PAYMENT payload, checked against our terms.
  function parsePayment(header, v1) {
    const p = unb64(header);
    if (v1) {
      insist(p.x402Version === 1 && p.scheme === 'exact' && p.network === V1_NETWORKS[terms.chainId], 'payment is not for exact on ' + V1_NETWORKS[terms.chainId]);
    } else {
      insist(p.x402Version === 2, 'unsupported x402Version');
      const a = p.accepted ?? {};
      insist(a.scheme === 'exact' && a.network === network && String(a.amount) === accepts.amount &&
        typeof a.asset === 'string' && getAddress(a.asset.toLowerCase()) === asset &&
        typeof a.payTo === 'string' && getAddress(a.payTo.toLowerCase()) === payTo, 'payment does not accept these requirements');
    }
    const { signature, authorization: z } = p.payload ?? {};
    insist(typeof signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(signature), 'invalid payment signature');
    insist(z && typeof z === 'object', 'missing authorization');
    insist(typeof z.from === 'string' && typeof z.to === 'string' && /^0x[0-9a-fA-F]{64}$/.test(z.nonce ?? ''), 'invalid authorization');
    insist(getAddress(z.to.toLowerCase()) === payTo, 'authorization pays someone else');
    insist(uint(z.value, 'value') === terms.atoms, 'authorization value must be exactly ' + terms.atoms);
    const validAfter = uint(z.validAfter, 'validAfter');
    const validBefore = uint(z.validBefore, 'validBefore');
    insist(validBefore <= now() + TIMEOUT_SECONDS + 60, 'authorization valid for too long');
    return { from: getAddress(z.from.toLowerCase()), nonce: z.nonce.toLowerCase(), validAfter, validBefore, signature, raw: p };
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      insist(size <= MAX_BODY, 'request body over ' + MAX_BODY + ' bytes');
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { insist(false, 'request body must be JSON'); }
  }

  const send = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*',
      'access-control-expose-headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE', ...headers });
    res.end(text);
  };
  const ask = (res, error) => {
    const body = required(error);
    send(res, 402, body, { 'payment-required': b64(body) });
  };

  return async function handle(req, res) {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'GET' && (path === '/' || path === '/.well-known/x402')) {
      // `resources` is the manifest shape x402 crawlers read (agent402.tools index: route URL, method, accepts).
      return send(res, 200, { service: connector.service, x402Version: 2, resource, accepts: [accepts],
        resources: [{ resource: resource.url, method: 'POST', description: resource.description, mimeType: resource.mimeType, accepts: [accepts] }] });
    }
    if (req.method === 'GET' && path === '/openapi.json') return send(res, 200, openapi);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'content-type, payment-signature, x-payment' });
      return res.end();
    }
    const own = path === new URL(resourceUrl).pathname;
    // GET/HEAD on the resource answer the same 402, so discovery probes (PayAI's Bazaar) see a paid resource; paying is POST.
    if (own && req.method === 'HEAD') {
      const body = required('PAYMENT-SIGNATURE header is required');
      res.writeHead(402, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'payment-required': b64(body) });
      return res.end();
    }
    if (own && req.method === 'GET') return ask(res, 'PAYMENT-SIGNATURE header is required; pay with POST ' + path);
    if (req.method !== 'POST' || !own) return send(res, 404, { error: 'POST ' + new URL(resourceUrl).pathname });
    const v2 = req.headers['payment-signature'];
    const v1 = req.headers['x-payment'];
    // An unpaid call gets the 402 whatever its body (directory probes send none); a paid one is checked before it is charged.
    if (v2 === undefined && v1 === undefined) { req.resume(); return ask(res, 'PAYMENT-SIGNATURE header is required'); }
    let input, pay, jobId;
    try {
      input = await readBody(req);
      connector.validate(input);
    } catch (error) { return send(res, 400, { error: error.message }); }
    try {
      pay = parsePayment(v2 ?? v1, v2 === undefined);
      jobId = pay.nonce.slice(2);
      insist(journal.get(jobId) === undefined, 'authorization nonce already used');
      await checkAuthorization({ chainId: terms.chainId, token: asset, name: terms.name, version: terms.version, from: pay.from,
        to: payTo, atoms: terms.atoms, validAfter: pay.validAfter, validBefore: pay.validBefore, nonce: pay.nonce }, pay.signature, now());
      if (facilitator) {
        // What the facilitator is given: the buyer's payload, with our resource and Bazaar extension when the client left them out.
        pay.forward = v1 ? pay.raw : { ...pay.raw, resource: pay.raw.resource ?? resource, extensions: { ...extensions, ...pay.raw.extensions } };
        pay.requirements = v1 ? acceptsV1 : accepts;
        const verdict = await facilitator.verify(pay.forward, pay.requirements);
        insist(verdict.isValid === true, 'facilitator refused the payment: ' + (verdict.invalidReason ?? 'invalid'));
      } else if (pub) {
        const [balance, used] = await Promise.all([
          pub.readContract({ address: asset, abi: TOKEN_ABI, functionName: 'balanceOf', args: [pay.from] }),
          pub.readContract({ address: asset, abi: TOKEN_ABI, functionName: 'authorizationState', args: [pay.from, pay.nonce] })]);
        insist(!used, 'authorization nonce already used on chain');
        insist(balance >= BigInt(terms.atoms), 'payer balance too low');
      }
      journal.sign({ jobId, chainId: terms.chainId, token: asset, payer: pay.from, payee: payTo, atoms: terms.atoms,
        validBefore: pay.validBefore, signature: pay.signature, nonce: pay.nonce, validAfter: pay.validAfter });
    } catch (error) {
      log('x402-refused', { error: error.message });
      return ask(res, error.message);
    }
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    let output = '';
    try {
      for await (const piece of connector.run(input, { signal: abort.signal })) {
        output += piece;
        insist(output.length <= MAX_OUTPUT, 'output over ' + MAX_OUTPUT + ' bytes');
      }
    } catch (error) {
      log('x402-job-failed', { jobId, error: error.message });
      return send(res, 502, { error: 'job failed, payment not taken: ' + error.message });
    }
    let transaction = '';
    if (facilitator) {
      // Settle before the output leaves: a payment that does not settle gets the 402 and no output.
      let settled;
      try { settled = await facilitator.settle(pay.forward, pay.requirements); } catch (error) { settled = { success: false, errorReason: error.message }; }
      if (settled.success !== true || !/^0x[0-9a-fA-F]{64}$/.test(settled.transaction ?? '')) {
        log('x402-settle-failed', { jobId, error: settled.errorReason ?? 'no transaction' });
        return ask(res, 'payment did not settle: ' + (settled.errorReason ?? 'no transaction'));
      }
      transaction = settled.transaction;
    }
    journal.advance(jobId, 'delivered', { receipt_id: 'x402:' + jobId });
    if (transaction) journal.advance(jobId, 'submitted', { tx_hash: transaction.toLowerCase() });
    log('x402-delivered', { jobId, payer: pay.from, atoms: terms.atoms, ...(transaction ? { transaction } : {}) });
    // Self-settled payments are submitted after delivery (seller-paid gas), so their transaction hash is not known yet.
    const receipt = b64({ success: true, transaction, network, payer: pay.from, amount: String(terms.atoms) });
    let result;
    try { result = JSON.parse(output); } catch { result = output; }
    send(res, 200, { service: connector.service, output: result }, { 'payment-response': receipt, 'x-payment-response': receipt });
  };
}

// The Bazaar discovery extension (@x402/extensions bazaar, body form): how to call the endpoint, for the Coinbase
// Bazaar, which indexes it from the first payment its facilitator settles.
export function bazaarExtension({ inputSchema = { type: 'object' }, inputExample = {} }) {
  return {
    info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: inputExample } },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
      properties: { input: { type: 'object', properties: {
        type: { type: 'string', const: 'http' }, method: { type: 'string', enum: ['POST', 'PUT', 'PATCH'] },
        bodyType: { type: 'string', enum: ['json', 'form-data', 'text'] }, body: inputSchema },
      required: ['type', 'method', 'bodyType', 'body'], additionalProperties: false } },
      required: ['input'],
    },
  };
}

// The OpenAPI 3.1 discovery document x402 directories read (x402scan, @agentcash/discovery): one paid POST operation,
// its price in USD (6-decimal USDC atoms) under x-payment-info, and the request and response body schemas.
export function openApiDocument({ service, path, description, atoms, inputSchema = { type: 'object' }, outputSchema = {} }) {
  const amount = (atoms / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return {
    openapi: '3.1.0',
    info: { title: 'SilkBroad ' + service, version: '1.0.0', description },
    paths: { [path]: { post: {
      operationId: service.replace(/[^A-Za-z0-9]+/g, '_'), summary: description, security: [],
      'x-payment-info': { price: { mode: 'fixed', currency: 'USD', amount }, protocols: [{ x402: {} }] },
      requestBody: { required: true, content: { 'application/json': { schema: inputSchema } } },
      responses: {
        200: { description: 'The job output', content: { 'application/json': { schema: {
          type: 'object', properties: { service: { type: 'string' }, output: outputSchema }, required: ['service', 'output'] } } } },
        400: { description: 'Invalid input (not charged)' },
        402: { description: 'Payment Required' },
      },
    } } },
  };
}

// Starts the endpoint on host:port; resolves to { origin, close() }.
export async function startX402({ bind = '127.0.0.1:0', ...options }) {
  const at = bind.lastIndexOf(':');
  const host = bind.slice(0, at), port = Number(bind.slice(at + 1));
  let handle;
  const server = createServer((req, res) => {
    handle(req, res).catch(error => { if (!res.headersSent) { res.writeHead(500); res.end(JSON.stringify({ error: error.message })); } });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const origin = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + server.address().port;
  const resourceUrl = options.resourceUrl ?? origin + '/' + options.connector.service;
  handle = x402Handler({ ...options, resourceUrl });
  return { origin, resourceUrl, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}
