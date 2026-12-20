// Discrete-event simulation of listing gossip on one machine (issue #64). Each virtual node runs the real
// gossip validator (checkGossiped) and the real ListingBook; the network between them is modeled: a GossipSub-like
// mesh (D=6, refilled from Dlo=4 on heartbeat), fixed per-link latency 20-200 ms, Poisson churn, and misbehaving
// nodes that publish forged listings and forward nothing. Honest nodes drop a peer from their mesh after its first
// invalid message (one invalid delivery already passes gossipsub's graylist threshold in gossip.mjs).
// Not modeled: IHAVE/IWANT lazy gossip, connection setup, CPU contention. Run: node netsim.mjs --nodes 10000
// Discovery (#260): with --hubs N, nodes no longer pick mesh peers from the whole network. Each node knows only the
// bootstrap hubs at first; it learns other peers by peer exchange (PX: a dialed peer names up to PX peers it knows, as
// gossipsub does on PRUNE), keeps at most KNOWN of them (oldest dropped) across restarts, and a full peer (D_HI) refuses
// the graft but still answers with PX. Misbehaving nodes answer PX with misbehaving peers only (an eclipse attempt).
// --hubs-stop-at S stops every hub at S seconds; `afterHubs` then reports reach of listings published after that.
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { encode, publicID, sign } from '../../src/protocol.mjs';
import { checkGossiped, ListingBook, listingTopic } from './gossip.mjs';

export const SERVICES = ['inference/sim-a-v1', 'inference/sim-b-v1', 'inference/sim-c-v1'];
const D = 6, D_LO = 4, D_HI = 12, PX = 16, KNOWN = 256, HEARTBEAT = 1, REFRESH = 900, TTL = 1800, FRAME = 64; // FRAME: per-message protocol overhead, bytes

function rng(seed) { // mulberry32: same seed, same network
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Queue { // binary min-heap of [time, seq, fn]
  #h = []; #seq = 0;
  get size() { return this.#h.length; }
  push(time, fn) {
    const h = this.#h, item = [time, this.#seq++, fn];
    let i = h.push(item) - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (less(h[p], item)) break; h[i] = h[p]; i = p; }
    h[i] = item;
  }
  pop() {
    const h = this.#h, top = h[0], last = h.pop();
    if (h.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1; if (l >= h.length) break;
        const c = l + 1 < h.length && less(h[l + 1], h[l]) ? l + 1 : l;
        if (less(last, h[c])) break;
        h[i] = h[c]; i = c;
      }
      h[i] = last;
    }
    return top;
  }
}
const less = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const round = x => x === null ? null : Math.round(x * 1000) / 1000;

export function simulate({ nodes = 1000, sellerShare = 0.1, spamShare = 0.01, churnPerHour = 0.05, duration = 1800,
  spamRate = 1, buyers = 200, sample = 200, seed = 1, start = Math.floor(Date.now() / 1000), hubs = 0, hubsStopAt = Infinity } = {}) {
  const random = rng(seed), pick = n => Math.floor(random() * n);
  const queue = new Queue();
  const latency = new Map(); // link "a b" (a<b) -> seconds, fixed per link
  const linkDelay = (a, b) => {
    const k = a < b ? `${a} ${b}` : `${b} ${a}`;
    let v = latency.get(k);
    if (v === undefined) latency.set(k, v = 0.02 + random() * 0.18);
    return v;
  };
  const spamCount = Math.round(nodes * spamShare);
  const node = Array.from({ length: nodes }, (_, i) => ({
    id: i, online: true, spam: i < spamCount, mesh: new Set(), banned: new Set(),
    book: i < spamCount + sample ? new ListingBook() : null, lite: new Map(), seen: new Set(), bytesIn: 0,
    hub: i >= nodes - hubs, known: new Set(),
  }));
  const online = () => node.filter(n => n.online && !n.hub);
  const hubNodes = node.filter(n => n.hub), spamIDs = node.filter(n => n.spam).map(n => n.id);
  const learn = (n, id) => {
    if (id === n.id || n.known.has(id)) return;
    if (n.known.size >= KNOWN) n.known.delete(n.known.values().next().value);
    n.known.add(id);
  };
  const exchange = (from, to) => { // `from` names up to PX peers it knows to `to`
    const pool = from.spam ? spamIDs : [...from.mesh, ...from.known];
    for (let i = 0; i < PX && pool.length; i++) learn(to, pool[pick(pool.length)]);
  };
  const graft = n => {
    if (!hubs) {
      for (let tries = 0; n.mesh.size < D && tries < 50; tries++) {
        const p = node[pick(nodes)];
        if (p === n || !p.online || n.mesh.has(p.id) || n.banned.has(p.id) || p.banned.has(n.id)) continue;
        n.mesh.add(p.id); p.mesh.add(n.id);
      }
      return;
    }
    if (!n.hub) for (const h of hubNodes) if (h.online) { learn(h, n.id); exchange(h, n); learn(n, h.id); }
    if (n.mesh.size) { const ids = [...n.mesh]; exchange(node[ids[pick(ids.length)]], n); }
    for (let tries = 0; n.mesh.size < D && tries < 20 && n.known.size; tries++) {
      const ids = [...n.known], p = node[ids[pick(ids.length)]];
      if (!p.online) { n.known.delete(p.id); continue; } // dial fails
      if (n.mesh.has(p.id) || n.banned.has(p.id) || p.banned.has(n.id)) continue;
      learn(p, n.id); exchange(p, n);
      if (p.mesh.size >= D_HI) continue; // full: PRUNE with PX
      n.mesh.add(p.id); p.mesh.add(n.id);
    }
  };
  if (!hubs) for (const n of node) graft(n);
  else for (const n of node) if (!n.hub) queue.push(random() * 60, () => graft(n)); // staggered first join via the hubs
  if (hubs && hubsStopAt < duration) queue.push(hubsStopAt, () => {
    for (const h of hubNodes) { h.online = false; for (const p of h.mesh) node[p].mesh.delete(h.id); h.mesh.clear(); }
  });

  const stats = { published: 0, deliveries: 0, duplicates: 0, rejected: 0, spamAccepted: 0, spamSent: 0, spamBytes: 0, joins: 0, leaves: 0 };
  const reach = []; // honest listings, with delivery delays
  const now = t => start + Math.floor(t);

  // A message: { id (small int), bytes, service, real, slot, verdict }. Sampled nodes run checkGossiped and ListingBook on
  // every delivery; the others reuse the verdict of the first real check of the same bytes (verification is
  // deterministic) and keep the same newest-per-slot rule in a plain Map, so 10,000 nodes fit in one process.
  let nextID = 0;
  const verdict = (msg, t) => {
    if (msg.verdict === undefined) {
      try { msg.verdict = checkGossiped(listingTopic(msg.service), msg.bytes, now(t)).body; } catch { msg.verdict = null; }
    }
    return msg.verdict;
  };
  const accept = (n, msg, t) => { // -> 'reject' | 'new' | 'old'
    if (n.book) {
      let listing;
      try { listing = checkGossiped(listingTopic(msg.service), msg.bytes, now(t)); } catch { return 'reject'; }
      return n.book.add(listing, now(t)) === 'new' ? 'new' : 'old';
    }
    const body = verdict(msg, t);
    if (!body || body.expiresAt <= now(t)) return 'reject';
    const held = n.lite.get(msg.slot);
    if (held && held.issuedAt >= body.issuedAt) return 'old';
    n.lite.set(msg.slot, body);
    return 'new';
  };
  const deliver = (t, from, to, msg) => {
    queue.push(t + linkDelay(from, to), t2 => {
      const n = node[to];
      if (!n.online || !n.mesh.has(from)) return; // link gone while in flight
      n.bytesIn += msg.bytes.length + FRAME; stats.deliveries += 1;
      if (!msg.real) stats.spamBytes += msg.bytes.length + FRAME;
      if (n.seen.has(msg.id)) { stats.duplicates += 1; return; }
      n.seen.add(msg.id);
      if (n.spam) return; // misbehaving: swallow honest traffic
      const result = accept(n, msg, t2);
      if (result === 'reject') { stats.rejected += 1; n.mesh.delete(from); node[from].mesh.delete(to); n.banned.add(from); return; }
      if (!msg.real) stats.spamAccepted += 1;
      if (result !== 'new') return;
      msg.times?.push(t2 - msg.at);
      for (const p of n.mesh) if (p !== from) deliver(t2, to, p, msg);
    });
  };
  const publish = (t, n, listing, service) => {
    const msg = { id: nextID++, bytes: encode(listing), service, real: true, slot: `${listing.publicKey} offer ${service}`, at: t, times: [] };
    msg.verdict = listing.body;
    n.seen.add(msg.id); accept(n, msg, t); stats.published += 1;
    reach.push(msg);
    for (const p of n.mesh) deliver(t, n.id, p, msg);
  };

  // Sellers: honest nodes, one service each, first listing within the first minute, re-signed every REFRESH.
  const sellers = [];
  for (const n of node) if (!n.spam && !n.hub && random() < sellerShare) {
    const seller = { n, key: generateKeyPairSync('ed25519').privateKey, service: SERVICES[pick(SERVICES.length)], port: 1 + pick(65535) };
    sellers.push(seller);
    const announce = t => {
      if (seller.n.online && t < duration) {
        const issuedAt = now(t);
        publish(t, seller.n, sign('listing', { side: 'offer', service: seller.service, origin: `https://s${seller.n.id}.sim.example:${seller.port}`,
          details: { model: 'sim' }, terms: { unit: 'simulated-credit/job', price: 1 + pick(10) }, issuedAt, expiresAt: issuedAt + TTL }, seller.key), seller.service);
      }
      if (t + REFRESH < duration) queue.push(t + REFRESH, announce);
    };
    queue.push(random() * 60, announce);
  }
  // Misbehaving nodes: one forged listing per second each (valid shape, bad signature), to their whole mesh.
  const forgerID = publicID(generateKeyPairSync('ed25519').privateKey);
  for (const n of node.filter(x => x.spam)) {
    const spam = t => {
      if (t >= duration) return;
      const issuedAt = now(t), service = SERVICES[pick(SERVICES.length)];
      const forged = { version: 1, kind: 'listing', publicKey: forgerID, signature: Buffer.alloc(64, n.id % 251).toString('base64url'),
        body: { side: 'offer', service, origin: `https://spam${n.id}.sim.example:443`, details: { model: 'sim' },
          terms: { unit: 'simulated-credit/job', price: pick(1000) }, issuedAt, expiresAt: issuedAt + TTL } };
      const msg = { id: nextID++, bytes: encode(forged), service, real: false, slot: `${forgerID} offer ${service}` };
      for (const p of n.mesh) { stats.spamSent += 1; deliver(t, n.id, p, msg); }
      queue.push(t + 1 / spamRate, spam);
    };
    queue.push(random(), spam);
  }
  // Churn: each online node leaves at churnPerHour; it rejoins after 1-10 minutes with an empty book.
  const churnRate = nodes * churnPerHour / 3600;
  const churn = t => {
    if (t >= duration || !churnRate) return;
    const n = node[pick(nodes)];
    if (n.online && !n.hub) {
      n.online = false; stats.leaves += 1;
      for (const p of n.mesh) node[p].mesh.delete(n.id);
      n.mesh.clear();
      queue.push(t + 60 + random() * 540, () => {
        n.online = true; if (n.book) n.book = new ListingBook(); else n.lite = new Map(); n.seen = new Set(); stats.joins += 1; graft(n);
      });
    }
    queue.push(t - Math.log(1 - random()) / churnRate, churn);
  };
  queue.push(0, churn);
  const heartbeat = t => { for (const n of node) if (n.online && n.mesh.size < D_LO) graft(n); if (t + HEARTBEAT < duration) queue.push(t + HEARTBEAT, heartbeat); };
  queue.push(HEARTBEAT, heartbeat);

  const wall = Date.now();
  let t = 0;
  while (queue.size) { const [time, , fn] = queue.pop(); t = time; fn(t); }

  // Report. Convergence: time until a listing reached 95% / 99% of the honest nodes online at the end.
  const end = Math.max(duration, t), honestOnline = online().filter(n => !n.spam);
  const target = f => Math.ceil(f * honestOnline.length);
  const conv = (f, from = -Infinity) => reach.filter(r => r.at >= from && r.at < end - 120).map(r => { // publisher counts itself
    const k = target(f) - 1, times = r.times.sort((a, b) => a - b);
    return k <= 0 ? 0 : times.length >= k ? times[k - 1] : Infinity;
  });
  const c95 = conv(0.95), c99 = conv(0.99);
  const live = new Set(sellers.filter(s => s.n.online).map(s => `${s.service} ${s.n.id}`));
  let found = 0, asked = 0;
  for (let i = 0; i < buyers && honestOnline.length; i++) {
    const b = honestOnline[pick(honestOnline.length)], want = SERVICES[pick(SERVICES.length)];
    if (!sellers.some(s => s.service === want && s.n.online)) continue;
    asked += 1;
    const bodies = b.book ? b.book.catalog({ now: now(end), service: want }).map(l => l.body)
      : [...b.lite.values()].filter(x => x.service === want && x.expiresAt > now(end));
    if (bodies.some(x => live.has(`${want} ${x.origin.slice(9).split('.')[0]}`))) found += 1;
  }
  const honest = node.filter(n => !n.spam && !n.hub);
  const after = hubs ? conv(0.95, hubsStopAt) : [];
  const bookBytes = honestOnline.filter(n => n.book).map(n => n.book.catalog({ now: now(end) }).reduce((s, l) => s + encode(l).length, 0));
  return {
    nodes, sellers: sellers.length, spamNodes: spamCount, durationSeconds: duration, wallSeconds: (Date.now() - wall) / 1000,
    convergenceSeconds: {
      p50to95: round(pct(c95, 0.5)), p95to95: round(pct(c95, 0.95)),
      p50to99: round(pct(c99, 0.5)), p95to99: round(pct(c99, 0.95)),
      listingsNeverAt99: c99.filter(x => x === Infinity).length, listingsMeasured: c99.length,
    },
    gossipBytesPerNodePerHour: Math.round(honest.reduce((s, n) => s + n.bytesIn, 0) / honest.length * 3600 / duration),
    duplicateShare: round(stats.duplicates / Math.max(1, stats.deliveries)),
    catalogBytesPerNode: { sampledNodes: bookBytes.length, p50: pct(bookBytes, 0.5), max: pct(bookBytes, 1) },
    buyersFindingSeller: round(found / Math.max(1, asked)),
    spam: { sent: stats.spamSent, rejected: stats.rejected, accepted: stats.spamAccepted,
      bytesPerHonestNodePerHour: Math.round(stats.spamBytes / Math.max(1, honest.length) * 3600 / duration) },
    churn: { leaves: stats.leaves, joins: stats.joins },
    ...(hubs ? { hubs, afterHubs: { stoppedAt: hubsStopAt < duration ? hubsStopAt : null, listingsMeasured: after.length,
      p50to95: round(pct(after, 0.5)), maxTo95: round(pct(after, 1)), listingsNeverAt95: after.filter(x => x === Infinity).length } } : {}),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = {}, argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    args[name] = Number(argv[i + 1]);
    if (!Number.isFinite(args[name])) throw new Error(`usage: node netsim.mjs [--nodes N] [--seller-share F] [--spam-share F] [--churn-per-hour F] [--duration S] [--seed N] [--hubs N] [--hubs-stop-at S]`);
  }
  const report = simulate(args);
  report.peakMemoryMB = Math.round(process.resourceUsage().maxRSS / 1024);
  console.log(JSON.stringify(report, null, 2));
}
