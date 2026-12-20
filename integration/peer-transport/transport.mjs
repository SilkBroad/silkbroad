// Peer transport over libp2p (TCP or WebSocket + Noise + Yamux, pinned circuit relays). Loopback by default, plus public
// WebSocket entry points (/dns4/HOST/tcp/443/wss, e.g. behind a TLS-terminating tunnel); a validated network policy opts into other hosts. Used by serve --peer-transport and buy --peer-route via cli.mjs.
import { Readable } from 'node:stream';
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@libp2p/noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { dcutr } from '@libp2p/dcutr';
import { circuitRelayTransport, circuitRelayServer } from '@libp2p/circuit-relay-v2';
import { privateKeyFromRaw, publicKeyFromRaw } from '@libp2p/crypto/keys';
import { peerIdFromPublicKey } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { ADDRESS, checkedNetwork } from './network.mjs';
import { listingPubsub } from './gossip.mjs';
import { checkJob, checkListing, clock, decode, encode, envelopeID, insist, jobSeconds, MAX_JOB_SECONDS, MAX_MESSAGE, publicID, publicKey } from '../../src/protocol.mjs';
import { verifyJobResponse } from '../../src/buyer.mjs';
import { isSubscription, PASS_HEADER, passHeader } from '../../src/passes.mjs';
import { CREDIT_HEADER, exchange, JOB_PROTOCOLS, JOBS, MAX_STREAM, PAYMENT_HEADER, readBytes, readLines } from '../../src/transport.mjs';

export { JOB_PROTOCOL as PROTOCOL, JOB_PROTOCOLS, LEGACY_JOB_PROTOCOL } from '../../src/transport.mjs';
export const DISPATCH_MS = 25000;
// Loopback TCP or WebSocket, or a public WebSocket entry point named by DNS on 443 (TLS ends at the entry point, e.g. a tunnel).
// Groups: 1 loopback port, 2 public host, 3 peer (or relay), 4 relayed destination.
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const BASE = String.raw`(?:\/ip4\/127\.0\.0\.1\/tcp\/([1-9][0-9]{0,4})(?:\/ws)?|\/dns4\/(${LABEL}(?:\.${LABEL})+)\/tcp\/443\/(?:wss|tls\/ws))`;
const DIRECT = new RegExp(String.raw`^${BASE}(?:\/p2p\/([A-Za-z0-9]+))?$`);
const ROUTE = new RegExp(String.raw`^${BASE}\/p2p\/([A-Za-z0-9]+)(?:\/p2p-circuit\/p2p\/([A-Za-z0-9]+))?$`);
const portOK = match => match[1] === undefined || Number(match[1]) <= 65535;
const hostOK = match => match[2] === undefined || (match[2].length <= 253 && !/^[0-9.]+$/.test(match[2]));

export function peerID(id) {
  publicKey(id); // Strict canonical SilkBroad public key encoding, including length.
  return peerIdFromPublicKey(publicKeyFromRaw(Buffer.from(id, 'base64url'))).toString();
}
export function checkRoute(route, seller, allowedRelays = [], network) {
  insist(typeof route === 'string' && route.length <= 512, 'invalid private route');
  const lab = network ? checkedNetwork(network) : null;
  const match = lab ? ADDRESS.exec(route) : ROUTE.exec(route);
  insist(match && (lab ? lab.accepts(route, false) && match[3] && (!route.includes('/p2p-circuit') || match[4]) : portOK(match) && hostOK(match)),
    'expected explicit loopback TCP/WebSocket route, public /dns4/HOST/tcp/443/wss route, or validated guest route');
  const via = match[3], destination = match[4];
  insist((destination ?? via) === peerID(seller), 'route does not name pinned seller');
  insist(!destination || allowedRelays.includes(via), 'relay is not explicitly pinned');
  return multiaddr(route);
}
function defaultAddress(address) {
  const text = address.toString();
  const match = DIRECT.exec(text) || ROUTE.exec(text);
  return !!match && portOK(match) && hostOK(match);
}
export function connectionEvidence(connection) {
  return {
    path: connection.remoteAddr.toString().includes('/p2p-circuit') ? 'relayed' : 'direct',
    remotePeer: connection.remotePeer.toString(),
    limited: connection.limits != null,
    connectionId: connection.id, remoteAddr: connection.remoteAddr.toString(), direction: connection.direction,
    // Snapshot this application stream's connection; later DCUtR upgrades do not move it.
  };
}
// openGossip: also accept inbound connections from unpinned peers (gossip only; capped at OPEN_GOSSIP_CONNECTIONS).
// It never widens who may send jobs (the seller bridge checks its buyer keys), relay, or be dialed.
// openJobs: accept inbound connections from unpinned peers too, for jobs on an offer that signs its routes (open
// admission, #107; the seller bridge then takes any buyer). Same cap; it never widens relay or dialing.
export const OPEN_GOSSIP_CONNECTIONS = 64;
// wsPort: also listen for WebSocket on 127.0.0.1:wsPort, for a public entry point (a TLS tunnel forwards wss there).
export async function startPeerTransport({ key, allowedKeys, relayKeys = [], listenRelays = [], relay = false, gossip = [], openGossip = false, openJobs = false, wsPort, network, observe = () => {} }) {
  const lab = network ? checkedNetwork(network) : null;
  insist(wsPort === undefined || (!lab && Number.isInteger(wsPort) && wsPort >= 0 && wsPort <= 65535), 'invalid WebSocket listen port');
  const accepts = address => lab ? lab.accepts(address.toString(), false) : defaultAddress(address);
  const id = publicID(key);
  const allowed = new Set(allowedKeys.map(peerID));
  const relays = new Set(relayKeys.map(peerID));
  insist(allowed.size <= 16 && [...relays].every(id => allowed.has(id)), 'invalid private peer allowlist');
  const jwk = key.export({ format: 'jwk' });
  const transportKey = privateKeyFromRaw(Buffer.concat([Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url')]));
  insist(transportKey.publicKey.raw.length === 32 && Buffer.from(transportKey.publicKey.raw).toString('base64url') === id,
    'transport/application identity mismatch');
  const relayListen = listenRelays.map(route => {
    const match = lab ? ADDRESS.exec(route) : ROUTE.exec(route);
    insist(match && !route.includes('/p2p-circuit') && accepts(multiaddr(route)) && relays.has(match[3]), 'invalid pinned relay listener');
    return route + '/p2p-circuit';
  });
  const known = remote => allowed.has(remote.toString());
  insist(!openGossip || gossip.length > 0, 'open gossip needs at least one gossip service');
  const open = openGossip || openJobs;
  const welcome = remote => open || known(remote);
  const node = await createLibp2p({
    start: false, privateKey: transportKey,
    addresses: { listen: [lab?.listen ?? '/ip4/127.0.0.1/tcp/0', ...(wsPort === undefined ? [] : [`/ip4/127.0.0.1/tcp/${wsPort}/ws`]), ...relayListen], ...(lab?.announce.length ? { announce: lab.announce } : {}) },
    transports: [tcp(), ...(lab ? [] : [webSockets()]), circuitRelayTransport({ reservationConcurrency: 2, reservationCompletionTimeout: 3000, maxReservationQueueLength: 4, maxInboundStopStreams: 4, maxOutboundStopStreams: 4 })],
    connectionEncrypters: [noise()], streamMuxers: [yamux()],
    connectionManager: { maxConnections: open ? OPEN_GOSSIP_CONNECTIONS + 16 : 16, maxParallelDials: 4, dialTimeout: 3000, inboundConnectionThreshold: 64 },
    connectionGater: {
      denyDialPeer: remote => !known(remote),
      denyDialMultiaddr: address => !accepts(address),
      denyInboundConnection: connection => !accepts(connection.remoteAddr),
      denyOutboundConnection: (_, connection) => !accepts(connection.remoteAddr),
      denyInboundEncryptedConnection: remote => !welcome(remote),
      denyOutboundEncryptedConnection: remote => !known(remote),
      denyInboundRelayReservation: remote => !relay || !known(remote),
      denyOutboundRelayedConnection: (source, target) => !relay || !known(source) || !known(target),
      denyInboundRelayedConnection: (via, remote) => !relays.has(via.toString()) || !known(remote),
      filterMultiaddrForPeer: (remote, address) => welcome(remote) && accepts(address),
    },
    // No discovery, DHT, bootstrap, STUN, UPnP, WebRTC or public listeners (a public entry point is a loopback WebSocket behind a tunnel).
    services: {
      identify: identify(),
      dcutr: dcutr({ timeout: 1000, retries: 1, maxInboundStreams: 1, maxOutboundStreams: 1 }),
      ...(gossip.length ? { pubsub: listingPubsub(gossip) } : {}), // services whose listings to gossip among the same pinned peers (gossip.mjs)
      ...(relay ? { relay: circuitRelayServer({ hopTimeout: 3000, maxInboundHopStreams: 8, maxOutboundHopStreams: 8, maxOutboundStopStreams: 4,
        reservations: { maxReservations: 4, reservationTtl: 60000, defaultDurationLimit: 60000, defaultDataLimit: 262144n } }) } : {}),
    },
  });
  for (const event of ['connection:open', 'connection:close']) node.addEventListener(event, e =>
    observe({ event, ...connectionEvidence(e.detail) }));
  let timer;
  try {
    await Promise.race([node.start(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('bounded peer startup expired')), 8000); })]);
    insist(node.peerId.toString() === peerID(id), 'wrong transport identity');
    return node;
  } catch (error) { await node.stop(); throw error; }
  finally { clearTimeout(timer); }
}
function boundStream(stream, readLimit, writeLimit, idle = DISPATCH_MS) {
  stream.maxReadBufferLength = readLimit;
  stream.maxWriteBufferLength = writeLimit;
  stream.inactivityTimeout = idle;
}
// How long one job may run (#184): an offer with details.maxSeconds (e.g. a session) gets that plus 5 s, as on HTTP.
export function jobWindow(offerBody) {
  return offerBody.details?.maxSeconds === undefined ? DISPATCH_MS : Math.max(DISPATCH_MS, jobSeconds(offerBody) * 1000 + 5000);
}
async function send(stream, bytes, signal) {
  signal.throwIfAborted();
  if (!stream.send(bytes)) await stream.onDrain({ signal });
}
function bytes(chunk) { return chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(chunk.subarray()); }

// A test-only seller transport boundary, not another inference implementation.
// Existing HTTP node still checks the live offer/replay/cap/input and signs responses.
// open: take jobs from any buyer (offer routes = open admission, #107); the HTTP node must run with open admission.
export async function attachSellerBridge({ node, seller, buyerKeys = [], open = false, observe = () => {} }) {
  const buyers = new Set(buyerKeys);
  insist(node.peerId.toString() === peerID(seller.id), 'bridge seller identity mismatch');
  await node.handle([...JOB_PROTOCOLS], async (stream, connection) => {
    const abort = new AbortController(), signal = abort.signal;
    // Reading the job gets DISPATCH_MS; the job itself may then live until it expires (a long session, #184).
    let deadline = setTimeout(() => abort.abort(new Error('bounded bridge expired')), DISPATCH_MS);
    const closed = () => abort.abort(new Error('application stream closed'));
    const timedOut = () => stream.abort(new Error('bounded bridge expired'));
    signal.addEventListener('abort', timedOut, { once: true });
    stream.addEventListener('close', closed, { once: true });
    boundStream(stream, MAX_REQUEST, MAX_STREAM);
    let response;
    try {
      observe({ event: 'inbound-stream', ...connectionEvidence(connection) });
      const { job, payment, pass } = splitRequest(await readBytes({ async *[Symbol.asyncIterator]() { for await (const chunk of stream) yield bytes(chunk); } }, MAX_REQUEST));
      const { expiresAt } = checkJob(job, seller.id, clock(), MAX_JOB_SECONDS);
      clearTimeout(deadline);
      const window = Math.max(DISPATCH_MS, (expiresAt - clock()) * 1000 + 5000);
      deadline = setTimeout(() => abort.abort(new Error('bounded bridge expired')), window);
      insist((open || buyers.has(job.publicKey)) && connection.remotePeer.toString() === peerID(job.publicKey), 'buyer transport/signature mismatch');
      signal.throwIfAborted();
      observe({ event: 'forward', requestHash: envelopeID(job) });
      // The HTTP node checks the payment against its own offer terms, exactly as for an HTTP buyer.
      response = await exchange(seller.origin, JOBS, { method: 'POST', payload: job, signal, timeout: window, certificate: seller.certificate,
        headers: payment !== undefined ? { [PAYMENT_HEADER]: payment } : pass !== undefined ? { [PASS_HEADER]: pass } : {} });
      insist(response.statusCode === 200 && response.headers['content-type'] === 'application/x-ndjson', 'seller refused signed job');
      // The seller-reported prepaid balance goes first as one `credit=<atoms>` line (spec transport.md, #156).
      const credit = response.headers[CREDIT_HEADER];
      if (typeof credit === 'string' && CREDIT_VALUE.test(credit) && Number.isSafeInteger(Number(credit))) await send(stream, Buffer.from(`credit=${credit}\n`), signal);
      for await (const line of readLines(response, { lineLimit: MAX_MESSAGE, totalLimit: MAX_STREAM })) {
        await send(stream, Buffer.concat([line, Buffer.from('\n')]), signal);
        observe({ event: 'forwarded-frame', requestHash: envelopeID(job), kind: decode(line).kind });
      }
      await stream.close({ signal });
    } catch (error) {
      observe({ event: 'bridge-error', message: error.message });
      stream.abort(error);
    } finally {
      clearTimeout(deadline);
      response?.destroy();
      stream.removeEventListener('close', closed);
      signal.removeEventListener('abort', timedOut);
      abort.abort();
    }
  }, { maxInboundStreams: 1, maxOutboundStreams: 1, runOnLimitedConnection: true });
}

// A paid job (spec transport.md, #154): the job envelope, a newline, then the x-silkbroad-payment value.
// A pass job (#186): the job envelope, a newline, then `pass=` and the x-silkbroad-pass value (base64url, no `=`
// in payment values, so the two lines cannot be confused).
const MAX_PASS = 4096;
const MAX_REQUEST = MAX_MESSAGE + 1 + 'pass='.length + MAX_PASS;
const PAYMENT_VALUE = /^[\x21-\x7e]{1,1024}$/;
const PASS_LINE = /^pass=([A-Za-z0-9_-]{1,4096})$/;
const CREDIT_VALUE = /^(0|[1-9][0-9]{0,15})$/;
const CREDIT_PREFIX = Buffer.from('credit=');
// Strips an optional leading `credit=<atoms>` line from a job response stream; credit() then returns the value.
export function creditLine(source) {
  let credit, head = Buffer.alloc(0), done = false;
  const take = line => {
    const value = line.toString('latin1');
    insist(CREDIT_VALUE.test(value) && Number.isSafeInteger(Number(value)), 'invalid credit line');
    credit = Number(value);
  };
  const frames = (async function* () {
    for await (const chunk of source) {
      if (done) { yield chunk; continue; }
      head = Buffer.concat([head, chunk]);
      const prefix = head.subarray(0, CREDIT_PREFIX.length);
      if (!CREDIT_PREFIX.subarray(0, prefix.length).equals(prefix)) { done = true; yield head; continue; }
      const nl = head.indexOf(10);
      if (nl < 0) { insist(head.length <= 64, 'invalid credit line'); continue; }
      take(head.subarray(CREDIT_PREFIX.length, nl));
      done = true;
      if (nl + 1 < head.length) yield head.subarray(nl + 1);
    }
    if (!done && head.length) yield head;
  })();
  return { frames, credit: () => credit };
}
export function splitRequest(raw) {
  insist(raw.length <= MAX_REQUEST, 'request too large');
  const nl = raw.indexOf(10);
  if (nl < 0) return { job: decode(raw) };
  const line = raw.subarray(nl + 1).toString('latin1');
  const pass = PASS_LINE.exec(line);
  if (pass) return { job: decode(raw.subarray(0, nl)), pass: pass[1] };
  insist(PAYMENT_VALUE.test(line) && !line.startsWith('pass='), 'invalid payment line');
  return { job: decode(raw.subarray(0, nl)), payment: line };
}

// Exactly one authenticated route and one existing signed job. No fallback path.
// pay(offer, job, jobId) returns the payment value, required exactly when the offer has details.payment; its
// optional outcome(jobId, ok, credit, charged) learns how the job ended and the seller-reported balance (#156).
// pass (#186): a subscription pass envelope from this seller replaces the payment; the job then signs a zero cap.
export async function requestPeerJob({ node, peer: suppliedPeer, offer: suppliedOffer, job: suppliedJob, route, relayKeys = [], onChunk, onUsage, observe = () => {}, signal: callerSignal, network, connectionId, pay, pass }) {
  // Freeze exact signed values and pins before any asynchronous transport work.
  const peer = { ...suppliedPeer }, offer = decode(encode(suppliedOffer)), job = decode(encode(suppliedJob));
  const body = checkListing(offer, { peer });
  insist(!body.details.quoteRequired && !body.details.quoteAcceptanceRequired, 'quoted offers need their dedicated acceptance path');
  const request = checkJob(job, peer.id);
  insist(request.input !== undefined, 'peer transport carries only jobs with inline input');
  insist(pass === undefined || (isSubscription(offer) && request.maxCredits === 0 && pass.publicKey === peer.id),
    'a pass job is a zero-cap job on its seller\'s subscription offer');
  insist(request.offerId === envelopeID(offer) && request.service === body.service && (pass !== undefined || request.maxCredits >= body.terms.price),
    'job/offer mismatch');
  insist(peerID(job.publicKey) === node.peerId.toString(), 'buyer transport/signature mismatch');
  const paid = body.details.payment !== undefined && pass === undefined;
  insist(pass !== undefined || paid === (pay !== undefined), paid ? 'offer requires payment; configure a payment method' : 'offer takes no payment');
  const address = checkRoute(route, peer.id, relayKeys.map(peerID), network);
  const window = jobWindow(body);
  const remaining = Math.min(window, request.expiresAt * 1000 - Date.now(), body.expiresAt * 1000 - Date.now());
  insist(remaining > 0 && clock() < request.expiresAt, 'expired dispatch');
  const deadline = AbortSignal.timeout(remaining);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  let stream, payment;
  const abortStream = () => stream?.abort(new Error('bounded dispatch aborted'));
  signal.addEventListener('abort', abortStream, { once: true });
  try {
    signal.throwIfAborted();
    // force prevents reuse of a different path; a single exact multiaddr is supplied.
    let connection;
    if (connectionId !== undefined) {
      checkedNetwork(network);
      insist(typeof connectionId === 'string' && connectionId.length <= 256, 'invalid selected connection');
      connection = node.getConnections().find(candidate => candidate.id === connectionId);
      insist(connection && connection.status === 'open' && connection.remoteAddr.toString() === address.toString(), 'selected exact connection unavailable; no fallback');
    } else connection = await node.dial(address, { signal, force: true });
    insist(connection.remotePeer.toString() === peerID(peer.id), 'wrong authenticated seller');
    const path = connectionEvidence(connection);
    stream = await connection.newStream([...JOB_PROTOCOLS], { signal, runOnLimitedConnection: true });
    boundStream(stream, MAX_STREAM, MAX_REQUEST, window);
    const encoded = encode(job);
    insist(encoded.length <= MAX_MESSAGE, 'oversized signed job');
    let raw = encoded;
    if (paid) {
      payment = await pay(offer, job, envelopeID(job));
      insist(typeof payment === 'string' && PAYMENT_VALUE.test(payment), 'invalid payment value');
      raw = Buffer.concat([encoded, Buffer.from('\n' + payment, 'latin1')]);
    } else if (pass !== undefined) {
      const line = 'pass=' + passHeader(pass);
      insist(PASS_LINE.test(line), 'invalid pass');
      raw = Buffer.concat([encoded, Buffer.from('\n' + line, 'latin1')]);
    }
    signal.throwIfAborted();
    observe({ event: 'dispatch', requestHash: envelopeID(job), ...path });
    await send(stream, raw, signal); // the sole job transmission
    await stream.close({ signal }); // half-close request; signed response remains readable
    const { frames, credit } = creditLine((async function* () {
      for await (const chunk of stream) { signal.throwIfAborted(); yield bytes(chunk); }
    })());
    const response = Readable.from(frames, { objectMode: false });
    response.statusCode = 200;
    response.headers = { 'content-type': 'application/x-ndjson' };
    const result = await verifyJobResponse(response, peer, offer, job, onChunk, onUsage);
    signal.throwIfAborted();
    if (payment !== undefined) pay.outcome?.(envelopeID(job), true, credit(), result.receipt?.body?.simulatedCharged);
    return { ...result, transport: path, requestHash: envelopeID(job) };
  } catch (error) {
    if (payment !== undefined) pay.outcome?.(envelopeID(job), false);
    throw error;
  } finally {
    signal.removeEventListener('abort', abortStream);
    if (stream && stream.status !== 'closed') stream.abort(new Error('application finished'));
  }
}
