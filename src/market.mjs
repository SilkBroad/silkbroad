// SPDX-License-Identifier: Apache-2.0
// The market directory (spec transport.md#market-directory): how a seller nobody knows yet becomes visible to buyers.
// A seller announces its public origin to a directory node (POST /v1/market { origin }); the node reads that origin's
// own signed /v1/listings and lists its live offers on GET /v1/market. Listing is free and needs no account. Nothing is
// taken on trust: every offer carries the seller's signature over its own origin, the directory only lists origins
// that answered it, and buyers check every signature again and pay the seller directly.
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { checkListing, clock, encode, envelopeID, insist, keys, peerOrigin, publicKey } from './protocol.mjs';
import { exchange, getJSON, LISTINGS, MARKET, PUBLIC_CA, readJSON } from './transport.mjs';

export const MAX_MARKET_ORIGINS = 1000;
export const MAX_ORIGIN_OFFERS = 16;
export const MAX_MARKET_BODY = 1024 * 1024;
const MAX_ORIGIN_BODY = 512 * 1024;      // an origin may publish more offers than the directory lists
const RECHECK_SECONDS = 300;             // re-read each listed origin this often; one that fails twice is dropped
const DROP_AFTER = 2;
const MAX_CHECKS = 8;                    // origins being read at once
export const ANNOUNCE_MS = 10 * 60 * 1000;
const RETRY_MS = 30_000;

// Addresses a stranger's origin may not point at, so a directory cannot be used to reach its own network.
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(net, bits, 'ipv6');
export function privateAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return privateAddress(mapped[1]);
  const family = isIP(address);
  return family === 0 || PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
// dns.lookup that refuses a name with any private address; the connection uses exactly the checked answer.
export function publicLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (error, found) => {
    if (error) return callback(error);
    if (!found.length || found.some(({ address }) => privateAddress(address))) return callback(new Error('not a public address'));
    if (options.all) callback(null, found); else callback(null, found[0].address, found[0].family);
  });
}

const isLoopback = origin => /^https?:\/\/127\.0\.0\.1:/.test(origin);
// loopback: only for a directory that is itself on loopback (local tests and demos).
function checkOrigin(origin, loopback) {
  peerOrigin(origin);
  if (isLoopback(origin)) { insist(loopback && origin.startsWith('http://'), 'a listed origin must be public HTTPS'); return origin; }
  const { hostname } = new URL(origin);
  insist(isIP(hostname) ? !privateAddress(hostname) : hostname.includes('.'), 'a listed origin must be public HTTPS');
  return origin;
}
const certificateOf = origin => isLoopback(origin) ? undefined : PUBLIC_CA;

export class MarketRefusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// The directory of one node. deny: seller keys and host names (with subdomains) this operator does not list.
export function marketDirectory({ self, loopback = false, deny = [], keeps = () => true, read, now = clock } = {}) {
  const fetchListings = read ?? (origin => getJSON(origin, LISTINGS, MAX_ORIGIN_BODY, 5000, certificateOf(origin), { lookup: publicLookup }));
  const book = new Map(); // origin -> { offers, checkedAt, failures }, oldest seller first
  const checking = new Map(); // origin -> promise, so repeated announcements share one read
  const deniedHost = origin => { const h = new URL(origin).hostname; return deny.some(d => h === d || h.endsWith('.' + d)); };

  async function load(origin) {
    const listed = await fetchListings(origin);
    insist(Array.isArray(listed), 'invalid listings');
    const at = now(), offers = new Map(), slots = new Set();
    for (const env of listed) {
      if (offers.size >= MAX_ORIGIN_OFFERS) break;
      try {
        const body = checkListing(env, { now: at });
        const slot = env.publicKey + ' ' + body.service;
        if (body.side !== 'offer' || body.origin !== origin || env.publicKey === self || deny.includes(env.publicKey) || !keeps(env.publicKey) || slots.has(slot)) continue;
        slots.add(slot);
        offers.set(envelopeID(env), env);
      } catch { /* unsigned, expired or malformed listings are not listed */ }
    }
    return [...offers.values()];
  }
  function check(origin) {
    if (checking.has(origin)) return checking.get(origin);
    if (checking.size >= MAX_CHECKS) throw new MarketRefusal(429, 'busy');
    const run = (async () => {
      const held = book.get(origin);
      let offers;
      try { offers = await load(origin); } catch {
        if (held && (held.failures += 1) >= DROP_AFTER) book.delete(origin);
        if (held) held.checkedAt = now();
        // One answer for every failure: it must not tell a stranger what the directory can or cannot reach.
        throw new MarketRefusal(422, 'origin_not_readable');
      }
      if (!offers.length) { book.delete(origin); throw new MarketRefusal(422, 'no_live_offers'); }
      if (!held && book.size >= MAX_MARKET_ORIGINS) throw new MarketRefusal(429, 'market_full');
      book.set(origin, { offers, checkedAt: now(), failures: 0 }); // an existing key keeps its place
      return offers;
    })().finally(() => checking.delete(origin));
    checking.set(origin, run);
    return run;
  }
  return {
    get size() { return book.size; },
    async announce(payload) {
      let origin;
      try { keys(payload, 'origin'); origin = checkOrigin(payload.origin, loopback); } catch { throw new MarketRefusal(400, 'invalid_origin'); }
      if (deniedHost(origin)) throw new MarketRefusal(403, 'not_listed_here');
      const offers = await check(origin);
      return { listed: offers.map(env => ({ listingId: envelopeID(env), service: env.body.service, expiresAt: env.body.expiresAt })) };
    },
    // Live offers, one per seller origin in turn so that no seller crowds out the others when the answer is cut.
    listings({ service, seller, limit = MAX_MARKET_BODY } = {}) {
      const at = now(), out = [];
      const rows = [...book.values()].map(({ offers }) => offers.filter(({ publicKey: id, body }) => body.expiresAt > at &&
        (service === undefined || body.service === service) && (seller === undefined || id === seller)));
      let bytes = 2;
      for (let i = 0; i < MAX_ORIGIN_OFFERS; i++) for (const row of rows) {
        if (!row[i]) continue;
        bytes += encode(row[i]).length + 1;
        if (bytes > limit) return out;
        out.push(row[i]);
      }
      return out;
    },
    // Re-reads the origins that are due; the node calls it on a timer.
    async refresh() {
      const due = [...book].filter(([origin, { checkedAt }]) => checkedAt + RECHECK_SECONDS <= now() && !checking.has(origin))
        .slice(0, Math.max(0, MAX_CHECKS / 2 - checking.size));
      await Promise.allSettled(due.map(([origin]) => check(origin)));
      const at = now();
      for (const [origin, { offers }] of book) if (offers.every(env => env.body.expiresAt <= at)) book.delete(origin);
    },
  };
}

// Seller side (serve --announce): tells each directory about this node now and every 10 minutes, sooner after a failure.
export function startAnnouncing({ origin, directories, log = () => {}, everyMs = ANNOUNCE_MS, retryMs = RETRY_MS }) {
  let stopped = false;
  const timers = new Map(), told = new Map();
  const announce = async directory => {
    let state, wait = everyMs;
    try {
      const response = await exchange(directory, MARKET, { method: 'POST', payload: { origin }, timeout: 15_000, certificate: certificateOf(directory) });
      const body = await readJSON(response);
      if (response.statusCode !== 200) throw new Error(body?.error ?? 'HTTP ' + response.statusCode);
      state = { status: 'listed', directory, services: body.listed.map(l => l.service) };
    } catch (error) { state = { status: 'not-listed', directory, error: error.message }; wait = retryMs; }
    if (stopped) return;
    const text = JSON.stringify(state);
    if (told.get(directory) !== text) { told.set(directory, text); log(state); }
    timers.set(directory, setTimeout(announce, wait, directory));
  };
  for (const directory of directories) void announce(directory);
  return { stop() { stopped = true; for (const timer of timers.values()) clearTimeout(timer); } };
}

// Buyer side (--market URL): the offers a directory lists, each checked here again, and their sellers as peers.
export async function readMarket(directory, { service, seller } = {}) {
  if (seller !== undefined) publicKey(seller);
  const query = new URLSearchParams({ ...(service === undefined ? {} : { service }), ...(seller === undefined ? {} : { seller }) }).toString();
  const listed = await getJSON(directory, MARKET + (query ? '?' + query : ''), MAX_MARKET_BODY, 10_000, certificateOf(directory));
  insist(Array.isArray(listed), 'invalid market answer');
  const offers = [], peers = new Map();
  for (const env of listed) {
    try {
      const body = checkListing(env);
      checkOrigin(body.origin, isLoopback(directory));
      if (body.side !== 'offer' || (service !== undefined && body.service !== service) || (seller !== undefined && env.publicKey !== seller)) continue;
      // One origin per key: a key listed at two origins is used at the first one only.
      const peer = peers.get(env.publicKey) ?? { id: env.publicKey, origin: body.origin, certificate: certificateOf(body.origin) };
      if (peer.origin !== body.origin) continue;
      peers.set(peer.id, peer);
      offers.push(env);
    } catch { /* never show what does not verify */ }
  }
  return { offers, peers: [...peers.values()] };
}

// One offer as a buyer (or an agent) reads it. All text comes from the seller: untrusted.
export function describeOffer(env) {
  const { body } = env, { payment, description, exampleInput } = body.details;
  return { seller: env.publicKey, service: body.service, price: body.terms.price, ...(body.terms.per ? { per: body.terms.per } : {}),
    ...(typeof description === 'string' ? { description } : {}), ...(exampleInput === undefined ? {} : { example_input: exampleInput }),
    payment: payment && Number.isSafeInteger(payment.chainId) ? { chain_id: payment.chainId, token: payment.token,
      ...(Number.isFinite(payment.atomsPerCredit) ? { atoms: body.terms.price * payment.atomsPerCredit } : {}) } : null,
    origin: body.origin, expires_at: body.expiresAt };
}
export function searchOffers(offers, { q = '', maxPrice = Infinity, limit = 20 } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return offers.map(describeOffer).filter(o => o.price <= maxPrice && words.every(w =>
    `${o.service} ${o.description ?? ''} ${o.seller}`.toLowerCase().includes(w))).slice(0, limit);
}
