import http from 'node:http';
import https from 'node:https';
import { createHash, X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import { decode, encode, insist, peerOrigin, MAX_MESSAGE } from './protocol.mjs';

export const LISTINGS = '/v1/listings';
export const REFERRALS = '/v1/referrals';
export const LOCAL_REFERRALS = '/local/referrals';
export const REPORTS = '/v1/reports';
export const LOCAL_REPORTS = '/local/reports';
export const LOCAL_TRUST_LISTS = '/local/trust-lists';
export const CATALOG = '/local/catalog';
export const LOCAL_BIDS = '/local/bids';
export const LOCAL_CAPACITY = '/local/capacity';
export const JOBS = '/v1/jobs';
export const CLAIMS = '/v1/claims';
export const MARKET = '/v1/market';
// libp2p job stream (spec transport.md, #242): any service's jobs. Sellers also serve the former inference-shaped
// name until spec v1.2; buyers offer both, new first, so either side may be one version behind.
export const JOB_PROTOCOL = '/silkbroad/job/1.0.0';
export const LEGACY_JOB_PROTOCOL = '/silkbroad/signed-inference/1.0.0';
export const JOB_PROTOCOLS = Object.freeze([JOB_PROTOCOL, LEGACY_JOB_PROTOCOL]);
export const MAX_CATALOG = 160 * 1024;
export const MAX_STREAM = 96 * 1024;
// A paid job carries one payment authorization in this header (base64url canonical JSON, bound to the job ID).
export const PAYMENT_HEADER = 'x-silkbroad-payment';
// Seller-reported prepaid balance (atoms) left for the job's buyer key once this job is delivered (#66).
export const CREDIT_HEADER = 'x-silkbroad-credit';
export const PAID_SETTLEMENT = 'exact-eip3009';
// Certificate pin value meaning "trust the system CA store and check the host name" (sellers behind a
// TLS-terminating tunnel or reverse proxy whose certificate rotates). Jobs and responses stay signed either way.
export const PUBLIC_CA = 'public';

// One keep-alive agent per (origin, certificate pin): jobs and listing polls to the same peer reuse an open
// connection instead of paying TCP + TLS handshakes every time. The pin is checked on every new connection, and
// TLS session resumption stays off, so a reused socket is always one whose certificate already passed the pin.
const MAX_AGENTS = 256;
const FREE_SOCKET_MS = 4000; // below the node server's keepAliveTimeout, so we close idle sockets first
const agents = new Map();
function agentFor(encrypted, key, tls) {
  let agent = agents.get(key);
  if (agent) { agents.delete(key); agents.set(key, agent); return agent; }
  const options = { keepAlive: true, maxSockets: 32, maxFreeSockets: 4, timeout: FREE_SOCKET_MS, scheduling: 'lifo' };
  // TLS options live on the agent, not the request: a per-request checkServerIdentity stops Node reusing sockets.
  agent = encrypted ? new https.Agent({ ...options, ...tls, maxCachedSessions: 0 }) : new http.Agent(options);
  agents.set(key, agent);
  if (agents.size > MAX_AGENTS) {
    const [oldest, stale] = agents.entries().next().value;
    agents.delete(oldest);
    stale.destroy();
  }
  return agent;
}
// Drop every pooled connection (tests, or a process that wants to exit at once).
export function closeConnections() {
  for (const agent of agents.values()) agent.destroy();
  agents.clear();
}
export function connectionStats() {
  let open = 0;
  for (const agent of agents.values()) {
    for (const list of Object.values(agent.sockets)) open += list.length;
    for (const list of Object.values(agent.freeSockets)) open += list.length;
  }
  return { agents: agents.size, open };
}

export function exchange(origin, path, { method = 'GET', payload, timeout = 5000, signal: callerSignal, certificate, headers = {}, lookup } = {}) {
  const bytes = payload === undefined ? undefined : encode(payload);
  const deadline = AbortSignal.timeout(timeout);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  const endpoint = new URL(peerOrigin(origin));
  const encrypted = endpoint.protocol === 'https:';
  insist(encrypted === (certificate !== undefined), 'HTTPS requires an explicit peer certificate; HTTP accepts none');
  const publicCA = certificate === PUBLIC_CA;
  const identity = encrypted && !publicCA ? new X509Certificate(certificate) : null;
  // lookup (optional): a DNS lookup that refuses some addresses; connections made with it are pooled apart.
  const tls = publicCA ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : identity ? {
    minVersion: 'TLSv1.3', rejectUnauthorized: true, ca: identity.toString(),
    checkServerIdentity(hostname, peer) {
      return checkServerIdentity(hostname, peer) ||
        (peer.fingerprint256 === identity.fingerprint256 ? undefined : new Error('wrong peer TLS certificate'));
    },
  } : {};
  const client = encrypted ? https : http;
  const agent = agentFor(encrypted, endpoint.origin + ' ' + (publicCA ? PUBLIC_CA : identity ? identity.fingerprint256 : 'plain') + (lookup ? ' ' + lookup.name : ''),
    lookup ? { ...tls, lookup } : tls);
  const send = retry => new Promise((resolve, reject) => {
    const r = client.request({
      hostname: endpoint.hostname, port: endpoint.port || (encrypted ? 443 : 80), path, method, signal, agent,
      // No global agent, proxy environment or redirect.
      headers: { ...headers, ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) },
    }, resolve);
    r.on('error', error => {
      // A pooled socket the peer closed while idle: repeat a GET once on a fresh connection. A job (POST) is
      // never resent: the seller may have received it, and callers own that outcome. Clients drop idle sockets
      // before the node server does, which keeps this case rare.
      if (retry && method === 'GET' && r.reusedSocket && !signal.aborted && ['ECONNRESET', 'EPIPE'].includes(error.code)) resolve(send(false));
      else reject(error);
    });
    r.end(bytes);
  });
  return send(true);
}
export async function readBytes(body, limit) {
  let total = 0;
  const chunks = [];
  for await (const buf of body) {
    total += buf.length;
    insist(total <= limit, 'oversized HTTP body');
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}
export async function readJSON(body, limit = MAX_MESSAGE) { return decode(await readBytes(body, limit), limit); }
export function sendJSON(response, status, value) {
  const bytes = encode(value);
  response.writeHead(status, {
    'content-type': 'application/json', 'content-length': bytes.length, 'cache-control': 'no-store',
  });
  response.end(bytes);
}
// Same as sendJSON(200), with a content ETag: a client that already holds this exact body gets a bodiless 304.
export function sendCachedJSON(request, response, value) {
  const bytes = encode(value);
  const etag = '"' + createHash('sha256').update(bytes).digest('hex').slice(0, 32) + '"';
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304, { etag, 'cache-control': 'no-cache' });
    response.end();
    return;
  }
  response.writeHead(200, {
    etag, 'content-type': 'application/json', 'content-length': bytes.length, 'cache-control': 'no-cache',
  });
  response.end(bytes);
}
// Conditional GET: resolves { unchanged: true } on 304, else { value, etag }.
export async function getChangedJSON(origin, path, { limit = MAX_CATALOG, timeout, certificate, etag } = {}) {
  const response = await exchange(origin, path, { timeout, certificate, headers: etag ? { 'if-none-match': etag } : {} });
  if (etag && response.statusCode === 304) { response.resume(); return { unchanged: true }; }
  if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json') {
    response.destroy();
    throw new Error('unexpected catalog HTTP response');
  }
  const value = await readJSON(response, limit);
  const tag = response.headers.etag;
  return { value, etag: typeof tag === 'string' && tag.length <= 80 ? tag : undefined };
}
export async function getJSON(origin, path, limit = MAX_CATALOG, timeout, certificate, { lookup } = {}) {
  const response = await exchange(origin, path, { timeout, certificate, lookup });
  if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json') {
    response.destroy();
    throw new Error('unexpected catalog HTTP response');
  }
  return readJSON(response, limit);
}

export async function* readLines(body, { lineLimit, totalLimit }) {
  let pending = Buffer.alloc(0), total = 0;
  for await (const bytes of body) {
    total += bytes.length;
    insist(total <= totalLimit, 'oversized stream');
    pending = Buffer.concat([pending, bytes]);
    for (let i; (i = pending.indexOf(10)) !== -1; ) {
      insist(i <= lineLimit, 'oversized frame');
      yield pending.subarray(0, i);
      pending = pending.subarray(i + 1);
    }
    insist(pending.length <= lineLimit, 'oversized frame');
  }
  insist(pending.length === 0, 'partial stream frame');
}
