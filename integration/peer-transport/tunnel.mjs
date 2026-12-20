// SPDX-License-Identifier: Apache-2.0
// Byte tunnels over the peer transport (#106): a seller sells proxy bandwidth, metered per byte, KiB or MiB.
// One tunnel is one signed job on a metered offer: the buyer's job names a destination (input {host, port}),
// the seller's tunnel connector (#244) accepts it and names the address to dial, the seller dials that and relays bytes both ways until either side
// ends, the buyer's cap is used up or the offer's maxSeconds pass. Then the seller signs a receipt whose
// usage counts the bytes relayed (up + down, rounded up to the unit) and whose outputHash is the SHA-256 of
// the bytes it sent down, so the buyer checks both against its own count.
//
// Frames on the libp2p stream: 4-byte big-endian length, 1-byte type, payload.
//   JOB (buyer, first)  PAYMENT (buyer, second, only on a paid offer)  DATA (both ways)  END (buyer: no more bytes)
//   RECEIPT / ERROR (seller, last)
// Paid tunnels: an offer with details.payment needs a metering payment hook on the seller (the same shape as the
// node's: metered: true, authorize -> { limit }, delivered({ charged }), released). The hook's limit lowers the cap,
// the tunnel is journaled as delivered before the receipt goes out, and one that ends without a receipt is released.
import net from 'node:net';
import { createHash } from 'node:crypto';
import { checkJob, checkListing, decode, encode, envelopeID, insist, integer, ownRoutes, publicID, sign } from '../../src/protocol.mjs';
import { makeJob } from '../../src/buyer.mjs';
import { checkCharge, offerTerms } from '../../src/metering.mjs';
import { checkReceipt } from '../../src/verification.mjs';
import { PAID_SETTLEMENT } from '../../src/transport.mjs';
import { checkTunnelAddress } from '../../src/connector-process.mjs';
import { checkRoute, peerID } from './transport.mjs';

export const TUNNEL_PROTOCOL = '/silkbroad/tunnel/1.0.0';
export const TUNNEL_SERVICE = 'net/tunnel-v1';
export const UNIT_BYTES = { 'unit:byte': 1, 'unit:kib': 1024, 'unit:mib': 1024 * 1024 };
const JOB = 1, DATA = 2, END = 3, RECEIPT = 4, ERROR = 5, PAYMENT = 6;
const MAX_PAYMENT = 8192;
const MAX_FRAME = 65536;
const DESTINATION = /^([a-z0-9.-]{1,253}|\d{1,3}(?:\.\d{1,3}){3}):([1-9]\d{0,4})$/;

function frame(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length + 1);
  head[4] = type;
  return Buffer.concat([head, payload]);
}
const bytes = chunk => chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(chunk.subarray());
// Async iterator of { type, payload } from a libp2p stream.
async function* frames(stream) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, bytes(chunk)]);
    while (buffer.length >= 5) {
      const length = buffer.readUInt32BE(0);
      insist(length >= 1 && length <= MAX_FRAME + 1, 'oversized tunnel frame');
      if (buffer.length < 4 + length) break;
      yield { type: buffer[4], payload: buffer.subarray(5, 4 + length) };
      buffer = buffer.subarray(4 + length);
    }
  }
}
async function send(stream, data) {
  if (!stream.send(data)) await stream.onDrain();
}
async function sendData(stream, data) {
  for (let i = 0; i < data.length; i += MAX_FRAME) await send(stream, frame(DATA, data.subarray(i, i + MAX_FRAME)));
}
export function checkDestination(input) {
  insist(input && typeof input === 'object' && Object.keys(input).sort().join() === 'host,port', 'tunnel input is {host, port}');
  integer(input.port, 1, 65535, 'tunnel port');
  const text = `${input.host}:${input.port}`;
  insist(typeof input.host === 'string' && DESTINATION.test(text), 'invalid tunnel destination');
  return text;
}

// Seller: sign a metered tunnel offer. origin is the seller node's HTTP origin (where its catalog lives).
// payment: the seller's payment hook details (details.payment), for a paid tunnel offer.
// routes: the seller's own libp2p routes; a routed tunnel offer takes tunnels from any buyer (open admission, #193).
export function tunnelOffer({ key, origin, price, per = 'unit:kib', maxSeconds = 300, payment, routes, issuedAt = Math.floor(Date.now() / 1000) }) {
  insist(Object.hasOwn(UNIT_BYTES, per), 'tunnel unit is unit:byte, unit:kib or unit:mib');
  return sign('listing', { side: 'offer', service: TUNNEL_SERVICE, origin, terms: offerTerms(price, per),
    details: { delivery: 'tunnel', maxSeconds, ...(payment === undefined ? {} : { payment }),
      ...(routes === undefined ? {} : { routes: ownRoutes(routes, publicID(key)) }) }, issuedAt, expiresAt: issuedAt + 1800 }, key);
}

// Seller: relay pinned buyers' tunnels (any buyer's on a routed offer when open, #193) through a tunnel connector
// (#244): { delivery: 'tunnel', validate({destination}), connect({destination}, {signal}) -> "host:port" }. The
// connector decides which destinations it takes and where bytes go; nothing else is dialed. `allow` (a list of
// "host:port") is the shorthand for the built-in proxy connector (proxy-connector.mjs).
// offers() returns the seller's live tunnel offers; a job must name one of them.
// payment: a metering payment hook (required to serve offers with details.payment, refused otherwise).
export async function attachTunnelSeller({ node, key, offers, buyerKeys, open = false, allow, connector, payment, observe = () => {}, maxTunnels = 8 }) {
  insist(payment === undefined || (payment.metered === true && typeof payment.authorize === 'function' &&
    typeof payment.delivered === 'function'), 'paid tunnels need a metering payment hook');
  insist((allow === undefined) !== (connector === undefined), 'a tunnel seller needs either allow or a connector');
  if (connector === undefined) connector = (await import('./proxy-connector.mjs')).proxyConnector({ allow });
  insist(connector.delivery === 'tunnel' && connector.service === TUNNEL_SERVICE && typeof connector.validate === 'function' &&
    typeof connector.connect === 'function', 'not a net/tunnel-v1 tunnel connector');
  const buyers = new Set(buyerKeys);
  const seller = publicID(key);
  insist(node.peerId.toString() === peerID(seller), 'tunnel seller identity mismatch');
  await node.handle(TUNNEL_PROTOCOL, (stream, connection) => serveTunnel(stream, connection).catch(error => {
    observe({ event: 'tunnel-error', message: error.message });
    stream.abort(error);
  }), { maxInboundStreams: maxTunnels, maxOutboundStreams: 1, runOnLimitedConnection: false });

  async function serveTunnel(stream, connection) {
    const reader = frames(stream);
    const first = (await reader.next()).value;
    let socket;
    const fail = async message => {
      observe({ event: 'tunnel-refused', message });
      await send(stream, frame(ERROR, Buffer.from(message)));
      await stream.close();
    };
    if (first?.type !== JOB) return fail('first frame must be a signed job');
    let job, offer, destination, paid = false, authorized;
    try {
      job = decode(first.payload);
      const body = checkJob(job, seller, undefined, 600);
      insist(connection.remotePeer.toString() === peerID(job.publicKey), 'job signer is not the stream peer');
      offer = offers().find(o => envelopeID(o) === body.offerId);
      insist(offer && offer.body.service === body.service, 'unknown tunnel offer');
      // A routed offer on an open seller takes tunnels from any buyer; otherwise only pinned buyers.
      insist(buyers.has(job.publicKey) || (open && offer.body.details.routes !== undefined), 'buyer is not pinned');
      destination = checkDestination(body.input);
      await connector.validate({ destination });
      paid = offer.body.details.payment !== undefined;
      insist(!paid || payment, 'this seller takes no payment for that offer');
    } catch (error) { return fail(error.message); }
    const { per, price } = offer.body.terms, unit = UNIT_BYTES[per];
    let cap = job.body.maxCredits;
    const requestHash = envelopeID(job);
    if (paid) {
      // Authorize before dialing anything: a missing, invalid or replayed payment opens nothing and bills nothing.
      const second = (await reader.next()).value;
      if (second?.type !== PAYMENT || second.payload.length > MAX_PAYMENT) return fail('payment required');
      try { authorized = await payment.authorize({ job, jobId: requestHash, offer, header: second.payload.toString('latin1') }); }
      catch { return fail('invalid payment'); }
      const limit = authorized?.limit;
      if (!(Number.isSafeInteger(limit) && limit >= price && limit >= 0)) {
        await payment.released?.({ jobId: requestHash }).catch(() => {});
        return fail('insufficient credit');
      }
      cap = Math.min(cap, limit);
    }
    // The connector names the address to dial only now: a refused or unpaid tunnel never reaches it.
    let address;
    try { address = checkTunnelAddress(await connector.connect({ destination }, { signal: AbortSignal.timeout(30_000) })); }
    catch (error) {
      if (paid) await payment.released?.({ jobId: requestHash }).catch(() => {});
      return fail(error.message);
    }
    const maxBytes = price === 0 ? Infinity : Math.floor(cap / price) * unit;
    const downHash = createHash('sha256');
    let up = 0, down = 0, finished = false, capped = false;
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    // Returns how many of n more bytes still fit under the buyer's cap; marks the tunnel capped otherwise.
    const allowance = n => {
      const left = maxBytes - up - down;
      if (n > left) capped = true;
      return Math.max(0, Math.min(n, left));
    };
    const finish = reason => { if (!finished) { finished = true; resolveDone(reason); } };
    socket = net.connect({ host: offerHost(address), port: Number(address.split(':').pop()) });
    socket.on('error', error => finish('upstream-error: ' + error.message));
    socket.on('close', () => finish('upstream-closed'));
    socket.on('end', () => finish('upstream-ended'));
    let sending = Promise.resolve();
    socket.on('data', chunk => {
      const n = allowance(chunk.length);
      if (n > 0) { down += n; downHash.update(chunk.subarray(0, n)); }
      const part = chunk.subarray(0, n);
      sending = sending.then(() => part.length && sendData(stream, part));
      if (capped) finish('cap-reached');
    });
    const timer = setTimeout(() => finish('max-seconds'), (offer.body.details.maxSeconds ?? 300) * 1000);
    observe({ event: 'tunnel-open', requestHash, destination, ...(address === destination ? {} : { address }) });
    (async () => {
      try {
        for await (const { type, payload } of reader) {
          if (finished) break;
          if (type === END) { socket.end(); continue; }
          if (type === PAYMENT) { finish('bad-frame'); break; }
          if (type !== DATA) { finish('bad-frame'); break; }
          const n = allowance(payload.length);
          up += n;
          if (n > 0) socket.write(payload.subarray(0, n));
          if (capped) { finish('cap-reached'); break; }
        }
      } catch (error) { finish('stream-error: ' + error.message); }
    })();
    const reason = await done;
    clearTimeout(timer);
    socket.destroy();
    await sending.catch(() => {});
    const quantity = Math.ceil((up + down) / unit);
    const charged = price * quantity;
    const receipt = sign('receipt', { requestHash, seq: 1, outputHash: downHash.digest('hex'), simulatedCharged: charged,
      settlement: paid ? PAID_SETTLEMENT : 'local-simulation-only', usage: { per, quantity } }, key);
    observe({ event: 'tunnel-closed', requestHash, reason, up, down, quantity });
    let journaled = false;
    try {
      // Journal delivery before the buyer sees the receipt, so a crash never loses a delivered tunnel.
      if (paid) { await payment.delivered({ jobId: requestHash, receiptId: envelopeID(receipt), charged }); journaled = true; }
      await send(stream, frame(RECEIPT, encode(receipt)));
      await stream.close();
    } catch (error) {
      observe({ event: 'tunnel-receipt-undelivered', message: error.message });
      if (paid && !journaled) await payment.released?.({ jobId: requestHash }).catch(() => {});
    }
  }
}
const offerHost = destination => destination.slice(0, destination.lastIndexOf(':'));

// Buyer: open one tunnel to `destination` ("host:port") through the pinned seller. Returns
// { write(bytes), end(), onData(fn), done } where done resolves to { receipt, usage, up, down } after the
// receipt checks out against the buyer's own byte counts, the offer's terms and the cap.
// pay(offer, job, jobId) returns the payment value; required exactly when the offer has details.payment.
export async function openTunnel({ node, key, peer, offer, route, cap, destination, signal, pay }) {
  const body = checkListing(offer, { peer });
  insist(body.service === TUNNEL_SERVICE && body.details.delivery === 'tunnel', 'not a tunnel offer');
  const unit = UNIT_BYTES[body.terms.per];
  insist(unit, 'unsupported tunnel unit');
  const [host, port] = [destination.slice(0, destination.lastIndexOf(':')), Number(destination.split(':').pop())];
  checkDestination({ host, port });
  const paid = body.details.payment !== undefined;
  insist(paid === (pay !== undefined), paid ? 'offer requires payment; configure a payment method' : 'offer takes no payment');
  const job = makeJob(offer, key, cap, { host, port });
  const connection = await node.dial(checkRoute(route, peer.id), { signal, force: true });
  insist(connection.remotePeer.toString() === peerID(peer.id), 'wrong authenticated seller');
  const stream = await connection.newStream(TUNNEL_PROTOCOL, { signal });
  const requestHash = envelopeID(job);
  await send(stream, frame(JOB, encode(job)));
  if (paid) {
    const value = Buffer.from(String(await pay(offer, job, requestHash)), 'latin1');
    insist(value.length > 0 && value.length <= MAX_PAYMENT, 'invalid payment value');
    await send(stream, frame(PAYMENT, value));
  }
  let up = 0, down = 0, listener = () => {};
  const downHash = createHash('sha256');
  const done = (async () => {
    for await (const { type, payload } of frames(stream)) {
      if (type === DATA) { down += payload.length; downHash.update(payload); listener(Buffer.from(payload)); continue; }
      if (type === ERROR) throw new Error('seller refused tunnel: ' + payload.toString());
      insist(type === RECEIPT, 'unexpected tunnel frame');
      const receipt = decode(payload);
      const r = checkReceipt(receipt, peer.id, { paid });
      insist(r.settlement === (paid ? PAID_SETTLEMENT : 'local-simulation-only'), 'receipt settlement does not match the offer');
      insist(r.requestHash === requestHash, 'receipt for another job');
      insist(r.outputHash === downHash.digest('hex'), 'receipt does not match the bytes received');
      const usage = checkCharge(r, body.terms, cap);
      // The seller may have dropped bytes we wrote after the cap, never counted more than we sent and got.
      insist(usage.quantity <= Math.ceil((up + down) / unit), 'receipt counts more bytes than were relayed');
      if (stream.status !== 'closed') stream.abort(new Error('tunnel finished'));
      return { receipt, usage, up, down, requestHash };
    }
    throw new Error('tunnel closed without a receipt');
  })();
  done.catch(() => {});
  // pay.outcome(jobId, ok, credit, charged), if present, learns how the paid tunnel ended (metered deposits, #106).
  if (paid) done.then(({ receipt }) => pay.outcome?.(requestHash, true, undefined, receipt.body.simulatedCharged),
    () => pay.outcome?.(requestHash, false));
  return {
    requestHash,
    async write(data) { up += data.length; await sendData(stream, Buffer.from(data)); },
    async end() { await send(stream, frame(END)); },
    onData(fn) { listener = fn; },
    done,
  };
}

// Buyer: a local HTTP CONNECT proxy on 127.0.0.1. Each CONNECT host:port opens one tunnel (one job, `cap` each);
// onReceipt gets every checked receipt. Point any HTTP client's proxy setting at it.
export async function startConnectProxy({ node, key, peer, offer, route, cap, pay, port = 0, onReceipt = () => {}, onError = () => {} }) {
  const server = net.createServer(client => {
    let head = Buffer.alloc(0);
    const onHead = async chunk => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) { if (head.length > 8192) client.destroy(); return; }
      client.off('data', onHead);
      client.pause();
      const match = /^CONNECT (\S+) HTTP\/1\.[01]\r\n/.exec(head.subarray(0, end + 2).toString('latin1'));
      if (!match) { client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); return; }
      let tunnel;
      try { tunnel = await openTunnel({ node, key, peer, offer, route, cap, pay, destination: match[1] }); }
      catch (error) { onError(error); client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
      tunnel.onData(data => client.write(data));
      tunnel.done.then(result => { onReceipt(result); client.end(); }, error => { onError(error); client.destroy(); });
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = head.subarray(end + 4);
      if (rest.length) await tunnel.write(rest);
      client.on('data', data => { tunnel.write(data).catch(() => client.destroy()); });
      client.on('end', () => { tunnel.end().catch(() => {}); });
      client.on('error', () => tunnel.end().catch(() => {}));
      client.resume();
    };
    client.on('data', onHead);
    client.on('error', () => {});
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}
