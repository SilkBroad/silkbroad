// What `silkbroad serve --peer-transport` and `silkbroad buy --peer-route` load (dynamic import keeps root dependency-free).
import { filterOffers, INLINE_INPUT, isSession, MAX_SESSION_STEPS, preflightOffer, sessionCap } from '../../src/buyer.mjs';
import { inferenceTarget } from '../../src/inference.mjs';
import { clock, encode, envelopeID, insist, integer, MAX_CREDITS, offerRoutes, publicID } from '../../src/protocol.mjs';
import { checkPass, isSubscription } from '../../src/passes.mjs';
import { CATALOG, getJSON } from '../../src/transport.mjs';
import { createPeerBuyer } from './buyer.mjs';
import { attachSellerBridge, checkRoute, peerID, startPeerTransport } from './transport.mjs';
import { attachTunnelSeller, startConnectProxy, TUNNEL_SERVICE, tunnelOffer } from './tunnel.mjs';
import { proxyConnector } from './proxy-connector.mjs';
import { trustedReporters } from '../../src/moderation.mjs';
import { gossipPolicy, listingTopic, REPORT_TOPIC, ReportBook, startListingGossip, TRUST_LIST_TOPIC, TrustListBook } from './gossip.mjs';

const directRoute = node => node.getMultiaddrs().map(String).find(address => !address.includes('/p2p-circuit') && !address.includes('/ws'));
const wsRoute = node => node.getMultiaddrs().map(String).find(address => address.includes('/ws/'));

// Seller: listen on loopback libp2p and forward pinned buyers' signed jobs to the existing HTTP node.
// With gossip peers ({ id, route? }), also gossip listings for `services`: announce the node's own listings
// and add every valid gossiped listing to its /local/catalog. Reports ride their own topic the same way:
// the node announces its --share-report reports (again every 15 min for late joiners) and adds gossiped
// ones to /local/reports. Trust lists likewise: --share-trust-list files out, gossiped ones into /local/trust-lists.
// With openGossip, any peer may dial in to gossip (not to send jobs), so the node can serve as an open gossip hub.
// wsPort adds a loopback WebSocket listener: put a TLS tunnel in front and peers reach /dns4/HOST/tcp/443/wss/p2p/ID.
// tunnel ({ allow, price, per, maxSeconds }) also sells byte tunnels (#106) to the pinned buyers: the node publishes a
// metered net/tunnel-v1 offer on /v1/listings (and gossip) and relays only to the "host:port" destinations in allow.
// With openJobs the tunnel offer signs the same routes and takes tunnels from any buyer (#193).
// openJobs (#107): the HTTP node has an offer with open admission, so sign libp2p routes into it and take jobs from
// any buyer over libp2p. The signed routes are announceRoutes (e.g. a public /dns4/HOST/tcp/443/wss/p2p/ID behind a
// tunnel) or, without them, this node's own loopback TCP and WebSocket routes.
// policy ({ relay, accept, trusted, curators }, #114) decides which signers' gossip this node keeps and passes on; see trustPolicy.
export async function serveOverPeerTransport({ key, http, buyerKeys = [], gossipPeers = [], openGossip = false, services = [], wsPort, tunnel, openJobs = false, announceRoutes = [], policy = {}, observe = () => {} }) {
  insist(!announceRoutes.length || openJobs, 'announced routes need an offer with open admission');
  insist(Array.isArray(buyerKeys) && Array.isArray(gossipPeers) && (buyerKeys.length + gossipPeers.length > 0 || openGossip || openJobs),
    'peer transport needs at least one --peer-transport-buyer or --gossip-peer, --gossip-open, or an open-admission offer');
  const self = publicID(key);
  for (const id of buyerKeys) insist(id !== self, 'buyer key must differ from seller key');
  for (const { id } of gossipPeers) { peerID(id); insist(id !== self, 'gossip peer must differ from this node'); }
  // A gossip peer without a route is accepted when it dials in; one with a route is dialed (and redialed).
  const routes = gossipPeers.filter(p => p.route !== undefined).map(({ id, route }) => ({ address: checkRoute(route, id), peer: peerID(id) }));
  const gossiping = gossipPeers.length > 0 || openGossip;
  const trust = trustPolicy({ self, pinned: [...buyerKeys, ...gossipPeers.map(p => p.id)], http, ...policy });
  // The HTTP referral and report relay follows the same policy (#114).
  if (typeof http.attachPolicy === 'function') http.attachPolicy(trust.policy);
  insist(!openGossip || services.length > 0, '--gossip-open needs a service to gossip');
  if (tunnel) {
    insist(buyerKeys.length > 0 || openJobs, 'tunnels need at least one --peer-transport-buyer or an open-admission offer');
    // #244: tunnel.connector is any tunnel connector; tunnel.allow is the shorthand for the built-in proxy connector.
    insist((tunnel.allow === undefined) !== (tunnel.connector === undefined), 'tunnels need either allow or a connector');
    if (tunnel.connector === undefined) tunnel = { ...tunnel, connector: proxyConnector({ allow: tunnel.allow }) };
    services = [...new Set([...services, TUNNEL_SERVICE])];
  }
  const node = await startPeerTransport({ key, allowedKeys: [...new Set([...buyerKeys, ...gossipPeers.map(p => p.id)])],
    gossip: gossiping ? services : [], openGossip, openJobs, wsPort });
  let announcer;
  try {
    if (buyerKeys.length || openJobs) await attachSellerBridge({ node, seller: http, buyerKeys, open: openJobs });
    const ownRoutes = openJobs ? (announceRoutes.length ? announceRoutes : [directRoute(node), wsRoute(node)].filter(Boolean)) : undefined;
    if (openJobs) http.attachRoutes(ownRoutes);
    if (tunnel) {
      const { connector, allow, ...terms } = tunnel;
      const offers = tunnelOffers({ key, origin: http.origin, ...terms, ...(openJobs ? { routes: ownRoutes } : {}) });
      offers.current(); // signs now, so a bad price or unit fails before the node reports ready
      await attachTunnelSeller({ node, key, offers: offers.live, buyerKeys, open: openJobs, connector, observe,
        ...(tunnel.payment === undefined ? {} : { payment: tunnel.payment }) });
      http.attachOwnListings(() => [offers.current()]);
    }
    if (gossiping) announcer = gossipListings({ node, http, services, routes, policy: trust.policy, observe });
    if (announcer?.trustLists) trust.gossiped(() => announcer.trustLists.current());
  } catch (error) { await node.stop(); throw error; }
  return { route: directRoute(node), wsRoute: wsRoute(node), book: announcer?.book, reports: announcer?.reports, trustLists: announcer?.trustLists, stop: async () => { announcer?.stop(); await node.stop(); } };
}

// The seller's tunnel offer, re-signed every 15 min like the node's own listings; jobs may name any still-live one.
function tunnelOffers({ key, origin, price, per, maxSeconds, payment, routes }) {
  const live = new Map();
  let latest;
  const current = () => {
    const now = clock();
    for (const [id, offer] of live) if (offer.body.expiresAt <= now) live.delete(id);
    if (!latest || now - latest.body.issuedAt >= 900) {
      latest = tunnelOffer({ key, origin, price, per, ...(maxSeconds === undefined ? {} : { maxSeconds }),
        ...(payment === undefined ? {} : { payment: payment.details }), ...(routes ? { routes } : {}), issuedAt: now });
      live.set(envelopeID(latest), latest);
    }
    return latest;
  };
  return { current, live: () => { current(); return [...live.values()]; } };
}

// Relay/accept policy for serve (#114). Trusted signers: pinned peers (buyers and gossip peers), extra `trusted` keys
// (serve --trust-reporter), and keys on live trust lists by `curators` (serve --trust-curator, gossiped or shared) or on
// the node's own --share-trust-list lists. The node's own key is always kept and relayed. Recomputed at most once a second.
export function trustPolicy({ self, pinned = [], http, relay = 'all', accept = 'all', trusted = [], curators = [] }) {
  const fixed = [...new Set([...pinned, ...trusted])];
  let lists = () => [], cached, at = -Infinity;
  const current = () => {
    if (Date.now() - at >= 1000) {
      const shared = typeof http?.sharedTrustLists === 'function' ? http.sharedTrustLists() : [];
      cached = trustedReporters({ trusted: fixed, curators: [self, ...curators], trustLists: [...shared, ...lists()] });
      at = Date.now();
    }
    return cached;
  };
  return {
    policy: gossipPolicy({ relay, accept, own: k => k === self, trusted: k => current().has(k) }),
    gossiped(read) { lists = read; at = -Infinity; },
  };
}

// Keep dialing the pinned gossip peers, announce each newly signed own listing once a topic peer is there.
export const REPORT_REANNOUNCE_MS = 15 * 60 * 1000;
function gossipListings({ node, http, services, routes, policy, observe, tick = 500 }) {
  const reporting = typeof http.attachReports === 'function';
  const curating = typeof http.attachTrustLists === 'function';
  const gossip = startListingGossip({ node, services, observe, policy, reports: reporting ? new ReportBook() : undefined,
    trustLists: curating ? new TrustListBook() : undefined });
  http.attachCatalog(() => gossip.book.catalog());
  if (reporting) http.attachReports(() => gossip.reports.current());
  if (curating) http.attachTrustLists(() => gossip.trustLists.current());
  const announced = new Set(), reportsAnnounced = new Map(), listsAnnounced = new Map(); // id -> last announce time
  // Announce each own signed envelope once a topic peer is there, and again every 15 min for late joiners.
  const reannounce = async (topic, envelopes, last, publish, event) => {
    if (node.services.pubsub.getSubscribers(topic).length === 0) return;
    const live = new Set();
    for (const envelope of envelopes) {
      const id = envelopeID(envelope);
      live.add(id);
      if (Date.now() - (last.get(id) ?? -Infinity) < REPORT_REANNOUNCE_MS) continue;
      last.set(id, Date.now());
      try { await publish(envelope); observe({ event, id }); }
      catch (error) { observe({ event: 'gossip-announce-failed', topic, message: error.message }); }
    }
    for (const id of last.keys()) if (!live.has(id)) last.delete(id);
  };
  let busy = false;
  const step = async () => {
    if (busy) return;
    busy = true;
    try {
      const connected = new Set(node.getConnections().map(c => c.remotePeer.toString()));
      await Promise.allSettled(routes.filter(r => !connected.has(r.peer)).map(r => node.dial(r.address)));
      for (const listing of http.listings()) {
        const id = envelopeID(listing), topic = listingTopic(listing.body.service);
        if (announced.has(id) || !services.includes(listing.body.service) ||
          node.services.pubsub.getSubscribers(topic).length === 0) continue;
        announced.add(id);
        try { await gossip.publish(listing); observe({ event: 'gossip-announced', topic, id }); }
        catch (error) { observe({ event: 'gossip-announce-failed', topic, message: error.message }); }
      }
      if (reporting) await reannounce(REPORT_TOPIC, http.sharedReports(), reportsAnnounced, r => gossip.publishReport(r), 'gossip-report-announced');
      if (curating) await reannounce(TRUST_LIST_TOPIC, http.sharedTrustLists(), listsAnnounced, l => gossip.publishTrustList(l), 'gossip-trust-list-announced');
      if (announced.size > 64) for (const id of [...announced].slice(0, announced.size - 64)) announced.delete(id);
    } finally { busy = false; }
  };
  const timer = setInterval(step, tick);
  void step();
  return { book: gossip.book, reports: gossip.reports, trustLists: gossip.trustLists, stop() { clearInterval(timer); gossip.stop(); } };
}

// Buyer: select the pinned seller's offer from the catalog, then send one signed job over the given route. No HTTP fallback.
// pay: the buyer's payment method (#154); a paid offer goes over libp2p only with one, else HTTP reports the error.
// input + target (#168): a connector buy (`buy --service S --input JSON`) instead of a prompt; same route, caps and payment.
// preflight (#170): the read-only HTTP listing check runs on the chosen offer before anything is dialed or signed.
// maxSteps + onUsage (#184): a session buy (`--session --max-steps N`) of a per-second session offer only; the job
// signs price x step x N (within the caps) and onUsage sees each signed step, as on HTTP.
// subscribe / pass (#186): subscribe buys a per-period offer and returns its signed pass; a pass job goes to that
// pass's seller only, signs a zero cap and sends the pass instead of a payment. Without either, per-period offers are skipped.
export async function buyOverPeerTransport({ node: catalogNode, nodeCertificate, catalog, key, peer, peers = peer ? [peer] : [], route, cap, prompt, service, model, input, target: wanted, onChunk, onUsage, maxSteps, visible, pay, limits, preflight = false, subscribe = false, pass }) {
  insist(typeof preflight === 'boolean', 'preflight must be boolean');
  if (maxSteps !== undefined) integer(maxSteps, 1, MAX_SESSION_STEPS, 'session steps');
  insist(peers.length > 0, 'provide an expected seller');
  insist(!(subscribe && pass !== undefined), 'subscribe or use a pass, not both');
  insist(maxSteps === undefined || (!subscribe && pass === undefined), 'a session is not a subscription');
  const wantsPeriod = subscribe || pass !== undefined;
  // No TLS pin: libp2p Noise authenticates the seller key. catalog: signed listings already fetched (e.g. a
  // sourcing seller's read of its source's /v1/listings, #197) instead of the local node's catalog.
  let target = wanted;
  if (input === undefined) {
    try { target = inferenceTarget(service, model); } catch (error) { if (route === undefined) return undefined; throw error; } // e.g. inference/prompt-v1 stays HTTP
  }
  // libp2p carries only inline input; a bigger input goes over HTTP as a detached input.
  const inline = encode(input ?? { prompt }).length <= INLINE_INPUT;
  if (route === undefined && !inline) return undefined;
  insist(inline, 'input too large for --peer-route; omit it to buy over HTTP');
  if (pass !== undefined) checkPass(pass, { buyer: publicID(key), service: target.service, now: clock() });
  const pinned = peers.map(({ id, origin }) => ({ id, origin }));
  const offerCap = pass === undefined ? cap : MAX_CREDITS;
  const [offer] = filterOffers(catalog ?? await getJSON(catalogNode, CATALOG, undefined, undefined, nodeCertificate), pinned, offerCap, target, visible)
    .filter(ad => maxSteps === undefined || isSession(ad)).filter(ad => isSubscription(ad) === wantsPeriod)
    .filter(ad => pass === undefined || ad.publicKey === pass.publicKey);
  // Without --peer-route (#107), dial the first route the seller signed into its offer; no offer, or an offer
  // without a route, returns undefined so the caller buys over HTTP instead (and reports its own errors).
  if (!offer && route === undefined) return undefined;
  insist(offer, 'no live, trusted ' + (maxSteps === undefined ? '' : 'session ') + (wantsPeriod ? 'subscription ' : '') + 'offer within the spend cap');
  const chosen = route ?? offerRoutes(offer)[0];
  if (chosen === undefined) return undefined;
  if (route === undefined && pass === undefined && (offer.body.details.payment !== undefined) !== (pay !== undefined)) return undefined;
  const seller = pinned.find(p => p.id === offer.publicKey);
  if (preflight) {
    // Default route: anything but a current listing falls back to HTTP, which preflights every offer itself.
    // --peer-route: a stale offer fails here; a refused HTTP connection is left to the route, the real path.
    let state;
    try { state = await preflightOffer(peers.find(p => p.id === seller.id), offer); }
    catch (error) { if (route === undefined) return undefined; throw error; }
    if (route === undefined && state !== 'ready') return undefined;
    insist(state !== 'stale', 'preflight: the seller no longer lists this offer');
    // Time and local visibility can change while the check runs.
    if (!filterOffers([offer], pinned, offerCap, target, visible).length) {
      if (route === undefined) return undefined;
      throw new Error('preflight: the offer expired or was filtered out');
    }
  }
  // Daily caps (#108, #160): the job's cap shrinks to what the journal leaves today for this seller. Over it, the
  // default path falls back to HTTP, which tries other offers and reports the cap; an explicit route fails here.
  let jobCap = pass !== undefined ? 0 : maxSteps === undefined ? cap : sessionCap(offer, cap, maxSteps);
  if (limits && pass === undefined) {
    jobCap = Math.min(jobCap, limits.room(seller.id));
    if (offer.body.terms.price > jobCap) {
      if (route === undefined) return undefined;
      throw new Error('daily spend cap reached for this seller');
    }
  }
  const transport = await startPeerTransport({ key, allowedKeys: [seller.id] });
  try {
    if (route === undefined) {
      // A default route the buyer cannot reach (e.g. a seller's loopback route) falls back to HTTP; the probe
      // happens before any job is signed or sent, so no job can run twice.
      try { await transport.dial(checkRoute(chosen, seller.id), { signal: AbortSignal.timeout(3000) }); } catch { return undefined; }
    }
    const buyer = createPeerBuyer({ node: transport, key, totalCap: jobCap });
    // The reservation is written once the job is signed and before it is sent, as on HTTP.
    let reserved;
    const onPrepared = limits && pass === undefined ? ({ job }) => { limits.reserve(envelopeID(job), seller.id, jobCap); reserved = envelopeID(job); } : undefined;
    let result;
    try {
      const order = input === undefined ? { service: target.service, model: target.model, prompt } : { input, target };
      result = await buyer.buy({ peer: seller, offer, route: chosen, ...order, maxPrice: jobCap, onChunk, onUsage, pay: pass === undefined ? pay : undefined, pass, onPrepared });
    } catch (error) {
      // An unpaid job that failed cost nothing; a paid one keeps its full reservation, since the seller may still settle it.
      if (reserved !== undefined && pay === undefined) limits.release(reserved);
      // A refused pass (expired, or over details.passJobs) closes the stream without a frame: libp2p has no 429.
      if (pass !== undefined) throw new Error('the seller refused the pass (expired, or pass_exhausted after ' + (offer.body.details.passJobs ?? 'its') + ' jobs); buy a new one with --subscribe: ' + error.message);
      throw error;
    }
    if (reserved !== undefined) limits.settle(reserved, result.receipt.body.simulatedCharged);
    return { ...result, route: chosen };
  } finally { await transport.stop(); }
}

// Buyer: pick the pinned seller's tunnel offer from the catalog and run a local HTTP CONNECT proxy; every CONNECT
// opens one tunnel job (at most `cap` each) over `route`, or by default over the offer's first signed route (#193).
// Resolves to { proxy, offer, route, stop } once listening.
// pay: the buyer's payment method, required exactly when the seller's tunnel offer is paid.
export async function tunnelOverPeerTransport({ node: catalogNode, nodeCertificate, key, peer: { id, origin }, route, cap, port = 0, visible, pay, onReceipt, onError }) {
  const peer = { id, origin };
  const [offer] = filterOffers(await getJSON(catalogNode, CATALOG, undefined, undefined, nodeCertificate), [peer], cap,
    { service: TUNNEL_SERVICE, delivery: 'tunnel' }, visible);
  insist(offer, 'no live, trusted tunnel offer within the spend cap');
  if (route === undefined) {
    route = offerRoutes(offer)[0];
    insist(route !== undefined, 'the seller\'s tunnel offer lists no route; give --peer-route');
  }
  checkRoute(route, id); // a route naming another key fails here, before the proxy listens
  const transport = await startPeerTransport({ key, allowedKeys: [peer.id] });
  try {
    const proxy = await startConnectProxy({ node: transport, key, peer, offer, route, cap, port, pay, onReceipt, onError });
    return { proxy: '127.0.0.1:' + proxy.port, offer, route, stop: async () => { await proxy.close(); await transport.stop(); } };
  } catch (error) { await transport.stop(); throw error; }
}
