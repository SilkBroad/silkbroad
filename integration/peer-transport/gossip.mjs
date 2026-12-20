// Listing and report gossip over libp2p GossipSub (issue #62): one topic per service, each message one signed
// listing, plus one report topic and one trust-list topic. Peers forward only messages that verify and are live; invalid senders lose score.
import { createHash } from 'node:crypto';
import { gossipsub, StrictNoSign, TopicValidatorResult } from '@libp2p/gossipsub';
import { createTopicScoreParams } from '@libp2p/gossipsub/score';
import { checkReport, checkSignedTrustList, MAX_REPORTS } from '../../src/moderation.mjs';
import { readLines } from '../../src/transport.mjs';
import { checkListing, clock, decode, encode, envelopeID, insist, MAX_MESSAGE, serviceID } from '../../src/protocol.mjs';

export const TOPIC_PREFIX = '/silkbroad/listings/1/';
export const BOOK_LIMIT = 20000;
// One signer holds at most this many listing slots (side x service), so a single key cannot fill a node's book.
export const LISTINGS_PER_SIGNER = 64;
export const REPORT_TOPIC = '/silkbroad/reports/1';
export const REPORT_BOOK_LIMIT = 20000;
export const TRUST_LIST_TOPIC = '/silkbroad/trust-lists/1';
export const TRUST_LIST_BOOK_LIMIT = 20000;
// Catalog sync: on each new connection a node asks the peer for its live listings once, so a node that joins (or
// rejoins) sees the market right away instead of waiting up to 15 minutes for sellers to re-sign and re-announce.
export const CATALOG_SYNC_PROTOCOL = '/silkbroad/catalog-sync/1';
export const REPORT_SYNC_PROTOCOL = '/silkbroad/reports-sync/1';
export const TRUST_LIST_SYNC_PROTOCOL = '/silkbroad/trust-lists-sync/1';
export const SYNC_MAX_BYTES = 16 * 1024 * 1024;
export const SYNC_MS = 20000;
// Per-peer gossip budget (token bucket on the forwarding peer): new messages beyond it are ignored before any
// signature check, so one connection cannot make a node verify, store or forward a flood. Honest traffic in a 10k-node
// network is about one new message per second per node (netsim), far below the refill rate.
export const GOSSIP_BURST = 512;
export const GOSSIP_PER_SECOND = 32;
export const GOSSIP_BUDGET_PEERS = 4096;

export class GossipBudget {
  #peers = new Map(); // peer id -> { tokens, at }
  constructor({ burst = GOSSIP_BURST, perSecond = GOSSIP_PER_SECOND, peers = GOSSIP_BUDGET_PEERS, now = () => Date.now() } = {}) {
    Object.assign(this, { burst, perSecond, peers, now });
  }
  // Spend one message for `peer`; false when its bucket is empty.
  take(peer) {
    const key = String(peer), at = this.now();
    let entry = this.#peers.get(key);
    if (entry) this.#peers.delete(key); // re-insert keeps Map order = least recently seen first
    else {
      entry = { tokens: this.burst, at };
      if (this.#peers.size >= this.peers) this.#peers.delete(this.#peers.keys().next().value);
    }
    entry.tokens = Math.min(this.burst, entry.tokens + (at - entry.at) * this.perSecond / 1000);
    entry.at = at;
    this.#peers.set(key, entry);
    if (entry.tokens < 1) return false;
    entry.tokens -= 1;
    return true;
  }
}

// Relay and accept policy (issue #114): advertising and ignoring are equally permissionless, and no node must
// propagate somebody else's messages. `accept` decides what this node keeps for itself (all | trusted); `relay` what it
// forwards and serves to syncing peers (all | trusted | own). `trusted(key)` and `own(key)` take a signer's public key;
// own messages are always kept and relayed. Ignored messages are neither stored nor forwarded, and cost the sender no score.
export const RELAY_POLICIES = ['all', 'trusted', 'own'];
export const ACCEPT_POLICIES = ['all', 'trusted'];
export function gossipPolicy({ relay = 'all', accept = 'all', trusted = () => false, own = () => false } = {}) {
  insist(RELAY_POLICIES.includes(relay), 'relay policy must be one of ' + RELAY_POLICIES.join(', '));
  insist(ACCEPT_POLICIES.includes(accept), 'accept policy must be one of ' + ACCEPT_POLICIES.join(', '));
  const known = key => own(key) || trusted(key);
  return {
    relay, accept,
    keeps: key => accept === 'all' || known(key),
    relays: key => relay === 'all' || own(key) || (relay === 'trusted' && trusted(key)),
  };
}

export function listingTopic(service) { return TOPIC_PREFIX + serviceID(service); }

// Listings are rare, so silence is not penalised; each invalid listing costs its sender heavily (squared, decaying).
const topicScore = () => createTopicScoreParams({ topicWeight: 1, timeInMeshWeight: 0, firstMessageDeliveriesWeight: 0,
  meshMessageDeliveriesWeight: 0, meshFailurePenaltyWeight: 0, invalidMessageDeliveriesWeight: -100, invalidMessageDeliveriesDecay: 0.5 });

// The libp2p service to pass as `services.pubsub`. Messages carry no libp2p signature or sender: the listing is signed.
export function listingPubsub(services) {
  return gossipsub({
    globalSignaturePolicy: StrictNoSign,
    msgIdFn: message => createHash('sha256').update(message.data).digest(),
    fallbackToFloodsub: false, emitSelf: false, allowPublishToZeroTopicPeers: true,
    maxInboundDataLength: MAX_MESSAGE + 1024,
    scoreParams: { topics: Object.fromEntries([...services.map(listingTopic), REPORT_TOPIC, TRUST_LIST_TOPIC].map(topic => [topic, topicScore()])) },
    scoreThresholds: { gossipThreshold: -10, publishThreshold: -50, graylistThreshold: -80 },
  });
}

// Bounded local book: newest listing per (seller key, side, service); expired entries go first when full.
// Each signer holds at most `perSigner` slots: a flooding key is refused ('full') and never evicts other signers.
export class ListingBook {
  #entries = new Map();
  #bySigner = new Map(); // signer key -> slot count
  constructor(limit = BOOK_LIMIT, perSigner = LISTINGS_PER_SIGNER) { this.limit = limit; this.perSigner = perSigner; }
  get size() { return this.#entries.size; }
  add(listing, now = clock()) {
    const body = checkListing(listing, { now });
    const slot = `${listing.publicKey} ${body.side} ${body.service}`, held = this.#entries.get(slot);
    if (held && envelopeID(held.listing) === envelopeID(listing)) return 'duplicate';
    if (held && held.body.issuedAt >= body.issuedAt) return 'stale';
    if (!held && (this.#bySigner.get(listing.publicKey) ?? 0) >= this.perSigner) this.#evictSigner(listing.publicKey, now);
    if (!held && (this.#bySigner.get(listing.publicKey) ?? 0) >= this.perSigner) return 'full';
    if (!held && this.#entries.size >= this.limit) this.#evict(now);
    if (!held && this.#entries.size >= this.limit) return 'full';
    if (held) this.#entries.delete(slot); // re-insert keeps Map order = oldest update first
    else this.#bySigner.set(listing.publicKey, (this.#bySigner.get(listing.publicKey) ?? 0) + 1);
    this.#entries.set(slot, { listing, body });
    return 'new';
  }
  get signers() { return this.#bySigner.size; }
  #remove(slot) {
    const key = this.#entries.get(slot).listing.publicKey, left = this.#bySigner.get(key) - 1;
    this.#entries.delete(slot);
    if (left) this.#bySigner.set(key, left); else this.#bySigner.delete(key);
  }
  #evictSigner(key, now) {
    for (const [slot, { listing, body }] of this.#entries) if (listing.publicKey === key && body.expiresAt <= now) this.#remove(slot);
  }
  #evict(now) {
    for (const [slot, { body }] of this.#entries) if (body.expiresAt <= now) this.#remove(slot);
    if (this.#entries.size < this.limit) return;
    let soonest;
    for (const [slot, { body }] of this.#entries) if (!soonest || body.expiresAt < soonest[1]) soonest = [slot, body.expiresAt];
    if (soonest[1] <= now + 60) this.#remove(soonest[0]); // keep fresh listings over newcomers when crowded
  }
  // Live listings, optionally for one service: the same array shape `/local/catalog` returns.
  catalog({ now = clock(), service } = {}) {
    const out = [];
    for (const { listing, body } of this.#entries.values())
      if (body.expiresAt > now && (!service || body.service === service)) out.push(listing);
    return out;
  }
}

// Bounded book of signed reports. Relaying never means trusting: each client's policy decides whose reports count.
// One reporter holds at most MAX_REPORTS slots, so a single key cannot fill the book; expired reports go first.
export class ReportBook {
  #entries = new Map(); // report id -> report
  #byReporter = new Map(); // reporter key -> count
  constructor(limit = REPORT_BOOK_LIMIT) { this.limit = limit; }
  get size() { return this.#entries.size; }
  add(report, now = clock()) {
    checkReport(report, now);
    const id = envelopeID(report);
    if (this.#entries.has(id)) return 'duplicate';
    if ((this.#byReporter.get(report.publicKey) ?? 0) >= MAX_REPORTS) return 'full';
    if (this.#entries.size >= this.limit) this.#evict(now);
    if (this.#entries.size >= this.limit) return 'full';
    this.#entries.set(id, report);
    this.#byReporter.set(report.publicKey, (this.#byReporter.get(report.publicKey) ?? 0) + 1);
    return 'new';
  }
  #remove(id) {
    const report = this.#entries.get(id), left = this.#byReporter.get(report.publicKey) - 1;
    this.#entries.delete(id);
    if (left) this.#byReporter.set(report.publicKey, left); else this.#byReporter.delete(report.publicKey);
  }
  #evict(now) {
    for (const [id, report] of this.#entries) if (report.body.expiresAt <= now) this.#remove(id);
  }
  // Live reports, newest first: what this node adds to /local/reports.
  current(now = clock()) {
    return [...this.#entries.values()].filter(r => r.body.expiresAt > now).reverse();
  }
}

// Bounded book of trust lists: the newest list per curator key (a curator re-signs to change its list).
// Holding a list never means trusting it: only clients that name the curator (--trust-curator) count it.
export class TrustListBook {
  #entries = new Map(); // curator key -> trust list, oldest update first
  constructor(limit = TRUST_LIST_BOOK_LIMIT) { this.limit = limit; }
  get size() { return this.#entries.size; }
  add(list, now = clock()) {
    const body = checkSignedTrustList(list, now), held = this.#entries.get(list.publicKey);
    if (held && envelopeID(held) === envelopeID(list)) return 'duplicate';
    if (held && held.body.issuedAt >= body.issuedAt) return 'stale';
    if (!held && this.#entries.size >= this.limit)
      for (const [curator, old] of this.#entries) if (old.body.expiresAt <= now) this.#entries.delete(curator);
    if (!held && this.#entries.size >= this.limit) return 'full';
    this.#entries.delete(list.publicKey);
    this.#entries.set(list.publicKey, list);
    return 'new';
  }
  // Live lists, newest update first; with `curators`, only theirs.
  current(now = clock(), curators) {
    const out = [];
    for (const list of this.#entries.values())
      if (list.body.expiresAt > now && (!curators || curators.includes(list.publicKey))) out.push(list);
    return out.reverse();
  }
}

export function checkGossipedTrustList(data, now = clock()) {
  const list = decode(Buffer.from(data), MAX_MESSAGE);
  checkSignedTrustList(list, now);
  return list;
}

export function checkGossipedReport(data, now = clock()) {
  const report = decode(Buffer.from(data), MAX_MESSAGE);
  checkReport(report, now);
  return report;
}

export function checkGossiped(topic, data, now = clock()) {
  const listing = decode(Buffer.from(data), MAX_MESSAGE);
  const body = checkListing(listing, { now });
  insist(topic === listingTopic(body.service), 'listing on the wrong service topic');
  return listing;
}

function chunkBytes(chunk) { return chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(chunk.subarray()); }

// Serve `items()` on `protocol`, one canonical envelope per line, then close.
async function serveSync({ node, protocol, items, observe, event, policy = gossipPolicy() }) {
  await node.handle(protocol, async stream => {
    const signal = AbortSignal.timeout(SYNC_MS);
    try {
      stream.maxReadBufferLength = 1024;
      let sent = 0;
      for (const item of items()) {
        if (!policy.relays(item.publicKey)) continue;
        const line = Buffer.concat([encode(item), Buffer.from('\n')]);
        if ((sent += line.length) > SYNC_MAX_BYTES) break;
        signal.throwIfAborted();
        if (!stream.send(line)) await stream.onDrain({ signal });
      }
      await stream.close({ signal });
    } catch (error) {
      observe({ event: `${event}-serve-failed`, message: error.message });
      stream.abort(error);
    }
  }, { maxInboundStreams: 2, maxOutboundStreams: 2 });
}

// Pull one peer's lines on `protocol`; `accept(envelope)` validates and stores one, returning the book's result.
// The first invalid envelope ends the sync; the valid ones before it are kept.
async function pullSync({ connection, protocol, accept, observe, event, policy = gossipPolicy() }) {
  const signal = AbortSignal.timeout(SYNC_MS);
  const counts = { new: 0, duplicate: 0, stale: 0, full: 0, ignored: 0 };
  let stream;
  try {
    stream = await connection.newStream(protocol, { signal });
    stream.maxReadBufferLength = SYNC_MAX_BYTES;
    await stream.close({ signal }); // nothing to send: the request is the stream itself
    const body = (async function* () { for await (const chunk of stream) { signal.throwIfAborted(); yield chunkBytes(chunk); } })();
    for await (const line of readLines(body, { lineLimit: MAX_MESSAGE, totalLimit: SYNC_MAX_BYTES }))
    {
      const envelope = decode(line, MAX_MESSAGE);
      counts[policy.keeps(envelope?.publicKey) ? accept(envelope) : 'ignored']++;
    }
    observe({ event: `${event}-synced`, remotePeer: connection.remotePeer.toString(), ...counts });
  } catch (error) {
    observe({ event: `${event}-sync-failed`, remotePeer: connection.remotePeer.toString(), message: error.message, ...counts });
    stream?.abort(error);
  }
  return counts;
}

// Serve this node's live listings for `services`.
export function handleCatalogSync({ node, book, services, policy, observe = () => {} }) {
  const wanted = new Set(services);
  return serveSync({ node, protocol: CATALOG_SYNC_PROTOCOL, observe, policy, event: 'catalog',
    items: () => book.catalog().filter(listing => wanted.has(listing.body.service)) });
}

// Ask one connected peer for its catalog and add each valid listing to `book`. One bad listing ends the sync.
export function pullCatalog({ connection, book, services, policy, observe = () => {} }) {
  const wanted = new Set(services);
  return pullSync({ connection, protocol: CATALOG_SYNC_PROTOCOL, observe, policy, event: 'catalog', accept: listing => {
    insist(wanted.has(checkListing(listing).service), 'synced listing for a service this node does not gossip');
    return book.add(listing);
  } });
}

// Reports and trust lists sync the same way, each on its own protocol, so a joining node sees them right away too.
export function handleReportSync({ node, reports, policy, observe = () => {} }) {
  return serveSync({ node, protocol: REPORT_SYNC_PROTOCOL, observe, policy, event: 'reports', items: () => reports.current() });
}
export function pullReports({ connection, reports, policy, observe = () => {} }) {
  return pullSync({ connection, protocol: REPORT_SYNC_PROTOCOL, observe, policy, event: 'reports', accept: report => reports.add(report) });
}
export function handleTrustListSync({ node, trustLists, policy, observe = () => {} }) {
  return serveSync({ node, protocol: TRUST_LIST_SYNC_PROTOCOL, observe, policy, event: 'trust-lists', items: () => trustLists.current() });
}
export function pullTrustLists({ connection, trustLists, policy, observe = () => {} }) {
  return pullSync({ connection, protocol: TRUST_LIST_SYNC_PROTOCOL, observe, policy, event: 'trust-lists', accept: list => trustLists.add(list) });
}

// Subscribe a started libp2p node (built with services.pubsub = listingPubsub()) to the given services.
export function startListingGossip({ node, services, book = new ListingBook(), reports, trustLists, budget = new GossipBudget(), policy = gossipPolicy(), observe = () => {} }) {
  const pubsub = node.services.pubsub;
  insist(pubsub, 'node was started without listing pubsub');
  const topics = new Set(services.map(listingTopic));
  // Over-budget peers: log once per throttled stretch, ignore (not forwarded, not stored, no score penalty).
  const throttled = new Set();
  const withinBudget = (peer, topic) => {
    if (budget.take(peer)) { throttled.delete(String(peer)); return true; }
    if (!throttled.has(String(peer))) { throttled.add(String(peer)); observe({ event: 'gossip-throttled', peer: String(peer), topic }); }
    return false;
  };
  // A valid message from a signer this node does not accept is ignored before storing; one it keeps but does not
  // relay is stored and ignored (gossipsub then neither forwards it nor penalises the sender).
  const verdict = (store, envelope) => {
    if (!policy.keeps(envelope.publicKey)) return TopicValidatorResult.Ignore;
    return store.add(envelope) === 'new' && policy.relays(envelope.publicKey) ? TopicValidatorResult.Accept : TopicValidatorResult.Ignore;
  };
  for (const topic of topics) {
    pubsub.topicValidators.set(topic, (peer, message) => {
      if (!withinBudget(peer, message.topic)) return TopicValidatorResult.Ignore;
      try {
        // Already-known or crowded-out listings are valid but not worth forwarding again.
        return verdict(book, checkGossiped(message.topic, message.data));
      } catch (error) {
        observe({ event: 'gossip-rejected', topic: message.topic, message: error.message });
        return TopicValidatorResult.Reject;
      }
    });
    pubsub.subscribe(topic);
  }
  // With a ReportBook, also gossip signed reports on their own topic.
  if (reports) {
    pubsub.topicValidators.set(REPORT_TOPIC, (peer, message) => {
      if (!withinBudget(peer, message.topic)) return TopicValidatorResult.Ignore;
      try {
        insist(message.topic === REPORT_TOPIC, 'report on the wrong topic');
        return verdict(reports, checkGossipedReport(message.data));
      } catch (error) {
        observe({ event: 'gossip-rejected', topic: message.topic, message: error.message });
        return TopicValidatorResult.Reject;
      }
    });
    pubsub.subscribe(REPORT_TOPIC);
  }
  // With a TrustListBook, also gossip curators' trust lists on their own topic.
  if (trustLists) {
    pubsub.topicValidators.set(TRUST_LIST_TOPIC, (peer, message) => {
      if (!withinBudget(peer, message.topic)) return TopicValidatorResult.Ignore;
      try {
        insist(message.topic === TRUST_LIST_TOPIC, 'trust list on the wrong topic');
        return verdict(trustLists, checkGossipedTrustList(message.data));
      } catch (error) {
        observe({ event: 'gossip-rejected', topic: message.topic, message: error.message });
        return TopicValidatorResult.Reject;
      }
    });
    pubsub.subscribe(TRUST_LIST_TOPIC);
  }
  const onMessage = event => {
    if (trustLists && event.detail.topic === TRUST_LIST_TOPIC) {
      observe({ event: 'gossip-trust-list', id: createHash('sha256').update(event.detail.data).digest('hex') });
      return;
    }
    if (reports && event.detail.topic === REPORT_TOPIC) {
      observe({ event: 'gossip-report', id: createHash('sha256').update(event.detail.data).digest('hex') });
      return;
    }
    if (!topics.has(event.detail.topic)) return;
    observe({ event: 'gossip-listing', topic: event.detail.topic, id: createHash('sha256').update(event.detail.data).digest('hex') });
  };
  pubsub.addEventListener('message', onMessage);
  // Catalog sync: serve our book, and pull each newly connected peer's book once per connection.
  const syncing = new Set();
  let stopped = false;
  const sync = async peer => {
    const key = peer.toString();
    if (syncing.has(key)) return;
    const connection = node.getConnections(peer).find(c => c.status === 'open' && c.limits == null);
    if (!connection) return;
    syncing.add(key);
    try {
      if (stopped) return;
      await Promise.all([pullCatalog({ connection, book, services, policy, observe }),
        reports && pullReports({ connection, reports, policy, observe }),
        trustLists && pullTrustLists({ connection, trustLists, policy, observe })]);
    }
    finally { syncing.delete(key); }
  };
  const onConnect = event => { sync(event.detail); };
  const ready = Promise.all([handleCatalogSync({ node, book, services, policy, observe }),
    reports && handleReportSync({ node, reports, policy, observe }),
    trustLists && handleTrustListSync({ node, trustLists, policy, observe })]).then(() => {
    if (stopped) return;
    node.addEventListener('peer:connect', onConnect);
    for (const peer of node.getPeers()) sync(peer);
  });
  return {
    ready,
    book,
    budget,
    policy,
    async publish(listing) {
      const body = checkListing(listing);
      const topic = listingTopic(body.service);
      insist(topics.has(topic), 'not subscribed to this service');
      book.add(listing);
      return pubsub.publish(topic, encode(listing));
    },
    reports,
    async publishReport(report) {
      insist(reports, 'report gossip is off');
      reports.add(report);
      return pubsub.publish(REPORT_TOPIC, encode(report));
    },
    trustLists,
    async publishTrustList(list) {
      insist(trustLists, 'trust list gossip is off');
      trustLists.add(list);
      return pubsub.publish(TRUST_LIST_TOPIC, encode(list));
    },
    stop() {
      stopped = true;
      node.removeEventListener('peer:connect', onConnect);
      ready.then(() => Promise.all([node.unhandle(CATALOG_SYNC_PROTOCOL),
        reports && node.unhandle(REPORT_SYNC_PROTOCOL), trustLists && node.unhandle(TRUST_LIST_SYNC_PROTOCOL)])).catch(() => {});
      pubsub.removeEventListener('message', onMessage);
      if (trustLists) { pubsub.unsubscribe(TRUST_LIST_TOPIC); pubsub.topicValidators.delete(TRUST_LIST_TOPIC); }
      if (reports) { pubsub.unsubscribe(REPORT_TOPIC); pubsub.topicValidators.delete(REPORT_TOPIC); }
      for (const topic of topics) { pubsub.unsubscribe(topic); pubsub.topicValidators.delete(topic); }
    },
  };
}
