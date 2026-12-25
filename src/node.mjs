import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import {
  checkCapacity, checkClaimsPolicy, checkJob, checkListing, clock, encode, envelopeID, insist, integer, keys, peerOrigin,
  inputHash, jobSeconds, MAX_CREDITS, MAX_INPUT, MAX_JOB_SECONDS, MAX_LISTING_TTL, MAX_MESSAGE, MAX_PASS_JOBS, ownRoutes, publicID, sha256, sign, string,
} from './protocol.mjs';
import { inferenceTarget, MAX_CHUNK, MAX_OUTPUT_FRAMES, mock } from './inference.mjs';
import { outputLimit } from './limits.mjs';
import { toAdapter } from './connectors.mjs';
import { checkPer, checkStep, isMetered, MAX_QUANTITY, Meter, offerTerms } from './metering.mjs';
import { checkPass, checkPeriod, issuePass, PASS_HEADER, readPassHeader } from './passes.mjs';
import {
  currentReferrals, MAX_REFERRALS_PER_RELAY, MAX_REFERRAL_BODY, readReferrals,
} from './referrals.mjs';
import { checkSignedTrustList, currentReports, MAX_REPORT_BODY, MAX_REPORTER_FILTER, MAX_TRUST_LISTS, MAX_REPORTS_PER_RELAY, readReports } from './moderation.mjs';
import { checkQuote } from './quotes.mjs';
import { ClaimRefusal, claimBook, MAX_CLAIM, takeClaim } from './claims.mjs';
import { checkQuoteAcceptance } from './quote-acceptance.mjs';
import {
  DEFAULT_CONCURRENCY, DEFAULT_IP_RATE, DEFAULT_KEY_RATE, MAX_CONCURRENCY, MAX_RATE, RateLimiter, Rejection, Simulation,
} from './simulation.mjs';
import { marketDirectory, MarketRefusal } from './market.mjs';
import { CATALOG, CLAIMS, LISTINGS, MARKET, JOBS, PAID_SETTLEMENT, PAYMENT_HEADER, CREDIT_HEADER, LOCAL_BIDS, LOCAL_CAPACITY, LOCAL_REFERRALS, LOCAL_REPORTS, LOCAL_TRUST_LISTS, REFERRALS, REPORTS, getChangedJSON, getJSON, readJSON, sendCachedJSON, sendJSON } from './transport.mjs';

// One signed chunk per this many milliseconds at most, plus one at the start (#63).
export const CHUNK_BATCH_MS = 100;

export const AD_REFRESH = 900;
// A changed capacity re-signs the offer at most this often (#286, spec listings.md#capacity).
export const CAPACITY_RESIGN = 10;
const MAX_STOCK = 1e15;
const PULL_INTERVAL = 250;
// Listings live 30 min and are re-signed every 15 min, or at once on change (a new posted bid). A peer whose listings did not change (304) is polled
// half as often each time, up to this; any change resets it. An unreachable peer backs off to 1 s.
export const MAX_PULL_INTERVAL = 5000;
const MAX_RETRY_INTERVAL = 1000;
// A pinned peer that fails this many polls in a row loses its listings from the view until it answers again,
// so a seller that went offline does not stay listed for the whole listing lifetime.
export const DROP_AFTER_FAILURES = 3;
export const MAX_PEERS = 16;
export const MAX_EXTRA_OFFERS = 64;
// Five canonical envelope values plus exactly 50 bytes of wrapper keys/punctuation.
export const MAX_QUOTED_JOB = 5 * MAX_MESSAGE + 50;
// A signed job plus its detached input ({ job, input }, #63).
export const MAX_JOB_BODY = MAX_MESSAGE + MAX_INPUT + 64;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);
// Bind on loopback by default; any IPv4 (0.0.0.0 for all interfaces) is allowed with TLS.
export function bindAddress(listen) {
  const m = typeof listen === 'string' && /^((?:\d{1,3}\.){3}\d{1,3}):(0|[1-9]\d{0,4})$/.exec(listen);
  insist(m && m[1].split('.').every(o => o === String(Number(o)) && Number(o) <= 255), 'expected bind IPv4:PORT');
  integer(Number(m[2]), 0, 65535, 'port');
  return { host: m[1], port: Number(m[2]) };
}
export async function startNode({
  key, listen, peers, price, demand, bidMax, adapter: givenAdapter = mock, connector, bidTarget = inferenceTarget(), pullInterval = PULL_INTERVAL, tls, referrals = false, policy: givenPolicy, shareReports = [], reportGossip = false, shareTrustLists = [],
  requireQuote = false, publicUrl, payment, maxConcurrent = DEFAULT_CONCURRENCY,
  openAdmission = false, keyRate = DEFAULT_KEY_RATE, ipRate = DEFAULT_IP_RATE, maxSeconds, gossipHub = false, per, step, period, passJobs,
  capacity, claims, extraOffers = [], description, exampleInput, market,
}) {
  // Problem reports (#289, spec claims.md): { dir, policy? } stores buyers' claims in dir and, with a policy,
  // signs details.claims { window, refund } into the offer.
  insist(claims === undefined || (price !== undefined && typeof claims.dir === 'string'), 'claims need a seller offer and a directory');
  if (claims?.policy !== undefined) checkClaimsPolicy(claims.policy);
  const claimStore = claims === undefined ? null : claimBook(claims.dir);
  // A connector (#101) is the documented way to plug in a service; `adapter` is its internal shape.
  insist(connector === undefined || givenAdapter === mock, 'choose a connector or an adapter, not both');
  const adapter = connector === undefined ? givenAdapter : toAdapter(connector);
  // More offers from one seller: [{ price, adapter }] signed beside the main offer, each for its own service at
  // its own per-job price (e.g. several resold x402 upstreams). Metering and quotes stay with the single main offer.
  insist(Array.isArray(extraOffers) && extraOffers.length <= MAX_EXTRA_OFFERS, 'at most ' + MAX_EXTRA_OFFERS + ' extra offers');
  insist(extraOffers.length === 0 || (price !== undefined && per === undefined && !requireQuote),
    'extra offers need a per-job main offer without quotes');
  const adapters = new Map([[adapter.id, adapter]]);
  for (const extra of extraOffers) {
    insist(extra && typeof extra.adapter?.stream === 'function' && typeof extra.adapter?.validate === 'function', 'extra offer needs an adapter');
    integer(extra.price, 0, MAX_CREDITS, 'extra offer price');
    insist(!adapters.has(extra.adapter.id), 'each offer needs its own service: ' + extra.adapter.id);
    adapters.set(extra.adapter.id, extra.adapter);
  }
  // What a stranger reads about the main offer (spec listings.md): plain text and one example input.
  const about = { ...(description === undefined ? {} : { description }), ...(exampleInput === undefined ? {} : { exampleInput }) };
  insist(Object.keys(about).length === 0 || price !== undefined, 'a description needs a seller offer');
  if (description !== undefined) string(description, 1, 300, 'offer description (1-300 UTF-8 bytes)');
  if (exampleInput !== undefined) {
    insist(exampleInput && typeof exampleInput === 'object' && !Array.isArray(exampleInput) && encode(exampleInput).length <= 512,
      'the example input must be a JSON object of at most 512 bytes');
    try { await adapter.validate(exampleInput); } catch (error) { insist(false, 'the service refuses the example input: ' + error.message); }
  }
  // Optional metering (#100): price per job, second or unit:NAME instead of one fixed price per job.
  if (per !== undefined) {
    checkPer(per);
    insist(price !== undefined, 'metering needs a seller offer');
    insist(!requireQuote, 'metered offers take no quotes yet');
    // A paid metered offer needs a hook that grants a credit limit per job and bills the metered charge (#104).
    insist(!payment || payment.metered === true, 'metered offers need a metering payment hook');
  }
  // Optional session step (#104): a per-second offer signs interim usage every `step` seconds.
  if (step !== undefined) {
    checkStep(step);
    insist(per === 'second', 'a session step needs a per-second offer');
  }
  // Subscriptions (#105): a per-period offer sells access for `period` seconds as a signed pass.
  insist((per === 'period') === (period !== undefined), 'a subscription offer needs --per period and a period');
  if (period !== undefined) checkPeriod(period);
  // Fair use (#149): at most passJobs jobs per pass, counted per pass requestHash until the pass expires.
  insist(passJobs === undefined || period !== undefined, 'a pass job cap needs a subscription offer');
  if (passJobs !== undefined) integer(passJobs, 1, MAX_PASS_JOBS, 'pass jobs');
  const passUses = new Map(); // pass requestHash -> { used, expiresAt }
  const countPassJob = ({ requestHash, expiresAt }) => {
    const now = clock();
    for (const [hash, use] of passUses) if (use.expiresAt <= now) passUses.delete(hash);
    const use = passUses.get(requestHash) ?? { used: 0, expiresAt };
    use.used += 1;
    passUses.set(requestHash, use);
  };
  // Optional per-offer job lifetime (#63): longer jobs and streams, up to MAX_JOB_SECONDS.
  if (maxSeconds !== undefined) integer(maxSeconds, 1, MAX_JOB_SECONDS, 'offer max seconds');
  integer(maxConcurrent, 1, MAX_CONCURRENCY, 'max concurrent jobs');
  // Seller capacity (#286): { available? } advertises details.capacity { concurrent, available } and enforces it.
  // available = units left to sell in the offer's `per` (absent = no stock limit, only concurrency is stated).
  insist(capacity === undefined || price !== undefined, 'capacity needs a seller offer');
  if (capacity !== undefined) {
    insist(capacity && typeof capacity === 'object' && Object.keys(capacity).every(k => k === 'available'), 'capacity takes { available }');
    if (capacity.available !== undefined) checkCapacity({ available: capacity.available });
  }
  let advertiseCapacity = capacity !== undefined;
  let stockLeft = capacity?.available; // units not sold and not held by a running job; undefined = unlimited
  // Open admission: any key may submit jobs (paid offers still need a valid payment), not only pinned
  // peers. Every request is then limited per client IP and every job per buyer key.
  insist(typeof openAdmission === 'boolean', 'openAdmission must be a boolean');
  insist(!openAdmission || price !== undefined, 'open admission needs a seller offer');
  insist(!openAdmission || !requireQuote, 'open admission does not support quote-required mode yet');
  integer(keyRate, 1, MAX_RATE, 'per-key job rate');
  integer(ipRate, 1, MAX_RATE, 'per-IP request rate');
  const keyLimit = openAdmission ? new RateLimiter(keyRate) : null;
  const ipLimit = openAdmission ? new RateLimiter(ipRate) : null;
  insist(typeof requireQuote === 'boolean', 'requireQuote must be a boolean');
  insist(!requireQuote || price !== undefined, 'quote-required mode needs a seller offer');
  // Optional payment hook: { details, authorize({ job, jobId, offer, header }), delivered({ jobId, receiptId, charged }),
  // released?({ jobId }) for an authorized job that was not delivered }. A metering hook (metered: true) returns
  // { limit } from authorize: the credits this job may use (e.g. the buyer's prepaid balance); the meter stops there.
  // The node stays chain-agnostic; the hook verifies and journals, settlement happens outside the request.
  insist(payment === undefined || (price !== undefined && typeof payment.authorize === 'function' &&
    typeof payment.delivered === 'function' && payment.details && typeof payment.details === 'object'), 'invalid payment hook');
  const id = publicID(key);
  // Replay reservations are process-local; old offers must not survive a restart.
  const offerNonce = randomBytes(16).toString('hex');
  const peerIndex = new Map(peers.map(peer => [peer.id, peer]));
  insist(peers.length <= MAX_PEERS && peers.length === peerIndex.size && !peerIndex.has(id),
    'peer keys must be unique, not this node, and at most ' + MAX_PEERS);
  if (price !== undefined) integer(price, 0, MAX_CREDITS, 'offer price');
  if (demand !== undefined) {
    string(demand, 1, 512, 'public demand (1–512 UTF-8 bytes)');
    integer(bidMax, 0, MAX_CREDITS, 'indicative bid maximum');
  }
  insist(shareReports.length === 0 || referrals || reportGossip, 'sharing reports requires referrals or report gossip');
  // Own reports this node shares with neighbors; validated now, expiry rechecked on every read.
  const ownReports = readReports(shareReports);
  insist(ownReports.size === shareReports.length, 'shared reports must be valid, signed and unexpired');
  // Own trust lists this node announces over gossip; same rule: valid now, expiry rechecked on every read.
  insist(Array.isArray(shareTrustLists) && shareTrustLists.length <= MAX_TRUST_LISTS, 'too many shared trust lists');
  insist(shareTrustLists.length === 0 || reportGossip, 'sharing trust lists requires report gossip');
  for (const list of shareTrustLists) checkSignedTrustList(list);
  const liveTrustLists = lists => lists.filter(list => { try { checkSignedTrustList(list); return true; } catch { return false; } });
  // A gossip hub (serve --gossip-open) may run with no listing of its own: it only relays signed gossip.
  insist(price !== undefined || demand !== undefined || peers.length > 0 || gossipHub, 'nothing to publish or discover');

  let origin;
  let publishAfter = 0;
  let lastSigned = 0;
  // Capacity changed: re-sign the offer soon, but at most every CAPACITY_RESIGN seconds.
  const capacityChanged = () => { if (advertiseCapacity) publishAfter = Math.min(publishAfter, lastSigned + CAPACITY_RESIGN); };
  const capacityNow = () => ({ concurrent: sim.concurrency, ...(stockLeft === undefined ? {} : { available: stockLeft }) });
  let routes; // libp2p routes signed into the offer (#107); set by the peer transport via attachRoutes
  let local = [];
  let postedBid = null; // signed by this node's own key via POST /local/bids
  const offers = new Map();
  const catalog = new Map();
  const sim = new Simulation({ concurrency: maxConcurrent });
  let pulling = false;
  const polls = new Map(); // peer id -> { etag, delay, next }
  let fetchingReferrals = false;
  let relayCursor = 0;
  const excluded = new Set([id, ...peerIndex.keys()]);
  const referralBook = new Map();
  // Relay/accept policy (#114): relays(key) = share this signer's records with others, keeps(key) = store them at all.
  // Default relays and keeps every valid record; the peer transport attaches the serve --relay/--accept policy.
  let policy = { relays: () => true, keeps: () => true };
  const setPolicy = given => {
    insist(typeof given?.relays === 'function' && typeof given?.keeps === 'function', 'policy needs relays(key) and keeps(key)');
    policy = given;
  };
  if (givenPolicy !== undefined) setPolicy(givenPolicy);
  const kept = rows => new Map([...rows].filter(([, env]) => policy.keeps(env.publicKey)));
  const reportBook = new Map();
  let extraCatalog = () => []; // e.g. listings gossiped over libp2p (integration/peer-transport)
  let extraReports = () => []; // e.g. reports gossiped over libp2p, already verified there
  const MAX_LOCAL_TRUST_LISTS = 256;
  let extraTrustLists = () => []; // e.g. trust lists gossiped over libp2p
  let extraOwn = () => []; // this node's own listings signed elsewhere, e.g. libp2p tunnel offers

  // /local/catalog: direct listings first, then extra ones, one copy of each envelope.
  function localCatalog() {
    const out = new Map();
    for (const env of liveDirect()) out.set(envelopeID(env), env);
    let extra = [];
    try { extra = extraCatalog(); } catch { /* an optional source never breaks the catalog */ }
    for (const env of extra) if (!out.has(envelopeID(env))) out.set(envelopeID(env), env);
    return [...out.values()];
  }

  function liveDirect(now = clock()) {
    return [...catalog.values()].flatMap(map => [...map.values()])
      .filter(env => env.body.expiresAt > now);
  }

  // Own listings as published on /v1/listings: the node's own plus extra ones it was handed (never another key's).
  function ownListings() {
    let extra = [];
    try { extra = extraOwn().filter(env => env?.publicKey === id && env.body.expiresAt > clock()); } catch { /* optional source */ }
    return [...publications(), ...extra];
  }

  function publications(now = clock()) {
    for (const [key, offer] of offers) {
      if (offer.body.expiresAt <= now) offers.delete(key);
    }
    if (now >= publishAfter) {
      const base = { origin, issuedAt: now, expiresAt: now + MAX_LISTING_TTL };
      local = [];
      if (price !== undefined) {
        const offer = sign('listing', {
          ...base, side: 'offer', service: adapter.id,
          details: { ...adapter.details, ...about, offerNonce, ...(maxSeconds === undefined ? {} : { maxSeconds }), ...(step === undefined ? {} : { step }), ...(period === undefined ? {} : { period }), ...(passJobs === undefined ? {} : { passJobs }), ...(payment ? { payment: payment.details } : {}), ...(requireQuote ? { quoteRequired: true, quoteAcceptanceRequired: true } : {}), ...(routes ? { routes } : {}), ...(advertiseCapacity ? { capacity: capacityNow() } : {}), ...(claims?.policy ? { claims: claims.policy } : {}) },
          terms: offerTerms(price, per),
        }, key);
        offers.set(envelopeID(offer), offer);
        local.push(offer);
        for (const extra of extraOffers) {
          const more = sign('listing', {
            ...base, side: 'offer', service: extra.adapter.id,
            details: { ...extra.adapter.details, offerNonce, ...(maxSeconds === undefined ? {} : { maxSeconds }), ...(payment ? { payment: payment.details } : {}), ...(routes ? { routes } : {}), ...(advertiseCapacity ? { capacity: capacityNow() } : {}), ...(claims?.policy ? { claims: claims.policy } : {}) },
            terms: offerTerms(extra.price),
          }, key);
          offers.set(envelopeID(more), more);
          local.push(more);
        }
      }
      if (postedBid && postedBid.body.expiresAt > now) local.push(postedBid);
      else if (demand !== undefined) local.push(sign('listing', {
        ...base, side: 'bid', service: bidTarget.service,
        details: {
          requirements: demand,
          ...(bidTarget.model === undefined ? {} : { model: bidTarget.model }),
          ...(bidTarget.algorithm === undefined ? {} : { algorithm: bidTarget.algorithm }),
        },
        terms: { unit: 'simulated-credit/job', indicativeMax: bidMax },
      }, key));
      publishAfter = now + AD_REFRESH;
      lastSigned = now;
    }
    return local;
  }

  async function pull() {
    if (pulling) return;
    pulling = true;
    try {
      const started = Date.now();
      await Promise.allSettled(peers.map(async peer => {
        const poll = polls.get(peer.id) ?? { delay: pullInterval, next: 0 };
        polls.set(peer.id, poll);
        if (started < poll.next) return;
        // Jitter keeps many nodes from polling one peer in lockstep.
        const schedule = delay => { poll.delay = delay; poll.next = started + delay * (0.75 + Math.random() / 4); };
        let result;
        try {
          result = await getChangedJSON(peer.origin, LISTINGS, {
            limit: 2 * MAX_MESSAGE + 10, timeout: 750, certificate: peer.certificate, etag: poll.etag,
          });
        } catch (error) {
          poll.failures = (poll.failures ?? 0) + 1;
          if (poll.failures >= DROP_AFTER_FAILURES) { catalog.delete(peer.id); poll.etag = undefined; }
          schedule(Math.min(Math.max(poll.delay, pullInterval) * 2, Math.max(MAX_RETRY_INTERVAL, pullInterval)));
          throw error;
        }
        poll.failures = 0;
        if (result.unchanged) { schedule(Math.min(poll.delay * 2, Math.max(MAX_PULL_INTERVAL, pullInterval))); return; }
        poll.etag = undefined;
        schedule(pullInterval);
        const arr = result.value;
        insist(Array.isArray(arr) && arr.length <= 2, 'invalid listing response');
        poll.etag = result.etag;
        const fresh = new Map();
        for (const env of arr) {
          try {
            checkListing(env, { peer });
            fresh.set(envelopeID(env), env);
          } catch { /* no unsigned or expired ads enter the view */ }
        }
        catalog.set(peer.id, fresh);
      }));
    } finally {
      pulling = false;
    }
  }

  async function pullReferralBatch() {
    if (fetchingReferrals || !peers.length) return;
    fetchingReferrals = true;
    const peer = peers[relayCursor++ % peers.length];
    try {
      // Only already configured neighbor endpoints are contacted. A lead has no dial authority.
      const rows = await getJSON(peer.origin, REFERRALS, MAX_REFERRAL_BODY, 750, peer.certificate);
      referralBook.set(peer.id, kept(readReferrals(rows, { excluded })));
    } catch { /* optional feature; preserve unexpired hints on a temporary failure */ }
    try {
      const rows = await getJSON(peer.origin, REPORTS, MAX_REPORT_BODY, 750, peer.certificate);
      reportBook.set(peer.id, kept(readReports(rows)));
    } catch { /* a neighbor without reports, or a temporary failure, keeps the last unexpired batch */ }
    finally { fetchingReferrals = false; }
  }

  async function runJob(request, response) {
    if (price === undefined) throw new Rejection(404, 'not_a_seller');
    if (request.headers['content-type'] !== 'application/json') throw new Rejection(415, 'expected_json');
    const limit = requireQuote ? MAX_QUOTED_JOB : MAX_JOB_BODY;
    if (Number(request.headers['content-length']) > limit) throw new Rejection(413, 'oversized_job');
    let env, body, evidence, input;
    try {
      const payload = await readJSON(request, limit);
      let detachedInput;
      if (requireQuote) {
        // This transport wrapper adds no fields or signature kinds to the core job.
        keys(payload, 'demand', 'quote', 'offer', 'job', 'acceptance');
        evidence = payload;
        env = payload.job;
      } else if (payload.kind === undefined) {
        // A large input travels beside the signed job; the job signs only its hash.
        keys(payload, 'job', 'input');
        env = payload.job;
        detachedInput = payload.input;
      } else env = payload;
      insist(encode(env).length <= MAX_MESSAGE, 'oversized signed job');
      // The offer's own lifetime limit is checked once the offer is known.
      body = checkJob(env, id, clock(), MAX_JOB_SECONDS);
      if (body.inputHash === undefined) {
        insist(detachedInput === undefined, 'unexpected detached input');
        input = body.input;
      } else {
        insist(detachedInput !== undefined && encode(detachedInput).length <= MAX_INPUT &&
          inputHash(detachedInput) === body.inputHash, 'detached input does not match its hash');
        input = detachedInput;
      }
    } catch { throw new Rejection(400, requireQuote ? 'invalid_quoted_job' : 'invalid_job'); }
    const author = env.publicKey;
    if (!peerIndex.has(author) && !openAdmission) throw new Rejection(403, 'unknown_buyer');
    // Charged only for a validly signed job, so a stranger cannot drain another key's budget with junk.
    if (keyLimit && !keyLimit.take(author)) throw new Rejection(429, 'rate_limited');

    const now = clock();
    publications(now);
    const offer = offers.get(body.offerId);
    if (!offer || body.service !== offer.body.service) throw new Rejection(404, 'unknown_offer_or_service');
    if (body.expiresAt - body.issuedAt > jobSeconds(offer.body)) throw new Rejection(400, 'job_outlives_offer_limit');
    let executionExpiresAt = body.expiresAt;
    if (requireQuote) {
      try {
        // Pin the buyer's advertised endpoint as well as its signing identity.
        checkListing(evidence.demand, { now, peer: peerIndex.get(author) });
        const quoted = checkQuote(evidence.quote, {
          demand: evidence.demand, offer: evidence.offer, buyer: author, seller: id, now,
        });
        // checkQuote binds the full signed offer; the job must select that same
        // offer in this process's live cache, including the restart nonce.
        insist(quoted.offerId === body.offerId && quoted.service === body.service, 'quote/job mismatch');
        executionExpiresAt = Math.min(executionExpiresAt, quoted.expiresAt);
        insist(executionExpiresAt > clock(), 'expired quoted job');
      } catch { throw new Rejection(400, 'invalid_quote'); }
      try {
        const accepted = checkQuoteAcceptance(evidence.acceptance, {
          demand: evidence.demand, offer: evidence.offer, quote: evidence.quote,
          job: env, buyer: author, seller: id, now,
        });
        executionExpiresAt = Math.min(executionExpiresAt, accepted.expiresAt);
        insist(executionExpiresAt > clock(), 'expired acceptance');
      } catch { throw new Rejection(400, 'invalid_acceptance'); }
    }
    const serving = adapters.get(offer.body.service);
    try { await serving.validate(input); } catch { throw new Rejection(400, 'invalid_service_input'); }

    const requestHash = envelopeID(env);
    const replayKey = author + ':' + body.requestId;
    // A subscriber's job (#105) presents a current pass this seller signed for this buyer and service;
    // it runs without payment and is billed nothing. A job without a pass on a subscription offer buys one.
    const subscription = offer.body.terms.per === 'period';
    const passValue = request.headers[PASS_HEADER];
    let onPass = false, passBody;
    if (passValue !== undefined) {
      if (!subscription) throw new Rejection(400, 'offer_takes_no_pass');
      try { passBody = checkPass(readPassHeader(passValue), { seller: id, buyer: author, service: offer.body.service, now: clock() }); }
      catch { throw new Rejection(402, 'invalid_pass'); }
      onPass = true;
      const cap = offer.body.details.passJobs;
      if (cap !== undefined && (passUses.get(passBody.requestHash)?.used ?? 0) >= cap) throw new Rejection(429, 'pass_exhausted');
    }
    // Stock (#286): a job holds one unit from the start (a pass job none: its pass was counted when sold); a metered
    // job then holds what its meter may use, and gives back what it did not use. Never more is sold than was left.
    const stocked = stockLeft !== undefined && !onPass;
    if (stocked && stockLeft < 1) throw new Rejection(429, 'sold_out');
    sim.reserve(replayKey, body.expiresAt, onPass ? 0 : offer.body.terms.price, body.maxCredits, now);
    let held = 0;
    if (stocked) { stockLeft -= 1; held = 1; capacityChanged(); }
    const giveBack = n => { if (n > 0 && stockLeft !== undefined) { stockLeft = Math.min(MAX_STOCK, stockLeft + n); capacityChanged(); } };
    const cancel = () => { sim.cancel(replayKey); giveBack(held); held = 0; };
    // Only accepted jobs count against the pass; refused ones (above, or replays in reserve) do not.
    if (onPass && offer.body.details.passJobs !== undefined) countPassJob(passBody);
    const billed = payment && !onPass;
    let authorized;
    if (billed) {
      const header = request.headers[PAYMENT_HEADER];
      if (typeof header !== 'string') { cancel(); throw new Rejection(402, 'payment_required'); }
      // Authorize before any work: a refused, replayed or underpaid authorization runs nothing.
      try { authorized = await payment.authorize({ job: env, jobId: requestHash, offer, header }); }
      catch { cancel(); throw new Rejection(402, 'invalid_payment'); }
    }
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    // Metered jobs (#100): the meter stops the connector once the buyer's cap is used up, and the job
    // still ends with a receipt for what was delivered. `stop` is that graceful end; `abort` is a failure.
    // A paid metered job also stops when the buyer's credit runs out: the hook's limit lowers the cap (#104).
    let cap = body.maxCredits;
    if (billed && isMetered(offer.body.terms)) {
      const limit = authorized?.limit;
      const usable = Number.isSafeInteger(limit) && limit >= 0 && limit >= offer.body.terms.price;
      if (!usable) {
        cancel();
        if (payment.released) await payment.released({ jobId: requestHash }).catch(() => {});
        throw new Rejection(402, 'insufficient_credit');
      }
      cap = Math.min(cap, limit);
    }
    const meter = isMetered(offer.body.terms)
      ? new Meter({ per: offer.body.terms.per, price: offer.body.terms.price, cap }) : null;
    // A metered job may use only the stock left when it starts (its one held unit plus the rest, up to its cap).
    if (held && meter && stockLeft !== undefined && meter.per !== 'job' && meter.per !== 'period') {
      const extra = Math.max(0, Math.min(meter.max, held + stockLeft) - held);
      stockLeft -= extra; held += extra; capacityChanged();
      meter.max = Math.min(meter.max, held);
    }
    const stop = new AbortController();
    const started = Date.now();
    let stopTimer = null;
    if (meter?.per === 'job' || (meter?.per === 'period' && !onPass)) meter.add(1);
    if (meter?.per === 'second' && meter.max < MAX_QUANTITY) {
      stopTimer = setTimeout(() => stop.abort(), meter.max * 1000);
    }
    // Sessions (#104): every offer step, the seller signs the seconds used so far and what they cost.
    let stepTimer = null, steps = 0;
    const sessionStep = meter?.per === 'second' ? offer.body.details.step : undefined;
    const lifetime = setTimeout(() => abort.abort(), Math.max(0, executionExpiresAt * 1000 - Date.now()));
    const signal = abort.signal;
    let seq = 0;
    let output = '';
    const maxOutput = outputLimit(offer.body.details);
    // Batched signing (#63): adapter pieces are joined into one signed chunk per CHUNK_BATCH_MS (or per MAX_CHUNK
    // bytes), so long, fine-grained streams cost few signatures and frames. The first piece goes out at once.
    let pending = '', lastFlush = 0, flushTimer = null;
    const flush = () => {
      clearTimeout(flushTimer); flushTimer = null;
      if (!pending || response.destroyed) return;
      insist(seq < MAX_OUTPUT_FRAMES, 'too many output chunks');
      const frame = sign('chunk', { requestHash, seq: seq++, text: pending }, key);
      pending = ''; lastFlush = Date.now();
      response.write(encode(frame).toString() + '\n');
    };
    try {
      response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store',
        ...(Number.isSafeInteger(authorized?.credit) && authorized.credit >= 0 ? { [CREDIT_HEADER]: String(authorized.credit) } : {}) });
      response.flushHeaders();
      if (sessionStep !== undefined) stepTimer = setInterval(() => {
        try {
          if (response.destroyed || stop.signal.aborted) return;
          meter.reach(Math.min(meter.max, Math.ceil((Date.now() - started) / 1000)));
          flush();
          const frame = sign('usage', { requestHash, step: ++steps, usage: meter.usage(), simulatedCharged: meter.charge }, key);
          response.write(encode(frame).toString() + '\n');
        } catch { abort.abort(); }
      }, sessionStep * 1000);
      const run = meter ? AbortSignal.any([signal, stop.signal]) : signal;
      try {
        for await (const text of serving.stream(input, run, meter ?? undefined)) {
          signal.throwIfAborted();
          if (requireQuote) insist(clock() < executionExpiresAt, 'expired quoted job');
          string(text, 1, MAX_CHUNK, 'chunk text');
          // The node counts bytes itself; other units come from the connector's meter.add(), called before
          // the connector yields what it counted, so a piece past the buyer's cap is never delivered.
          if (meter?.capped || (meter?.per === 'unit:byte' && !(meter.fits(Buffer.byteLength(text)) && meter.add(Buffer.byteLength(text))))) break;
          output += text;
          insist(Buffer.byteLength(output) <= maxOutput, 'oversized service output');
          if (Buffer.byteLength(pending) + Buffer.byteLength(text) > MAX_CHUNK) flush();
          pending += text;
          const wait = lastFlush + CHUNK_BATCH_MS - Date.now();
          if (wait <= 0) flush();
          else flushTimer ??= setTimeout(() => { try { flush(); } catch { abort.abort(); } }, wait);
          if (response.writableNeedDrain) await once(response, 'drain', { signal });
          if (stop.signal.aborted) break;
        }
      } catch (error) {
        // Only the meter's own stop ends a job gracefully; anything else fails it.
        if (!(stop.signal.aborted && !signal.aborted)) throw error;
      }
      clearInterval(stepTimer);
      if (meter?.per === 'second') meter.reach(Math.min(meter.max, Math.max(1, Math.ceil((Date.now() - started) / 1000))));
      flush();
      signal.throwIfAborted();
      if (requireQuote) insist(clock() < executionExpiresAt, 'expired quoted job');
      insist(seq > 0, 'empty service output');
      const fixedCharge = sim.complete(replayKey);
      giveBack(held - (meter ? meter.quantity : 1)); held = 0;
      const simulatedCharged = meter ? meter.charge : fixedCharge;
      const frame = sign('receipt', {
        requestHash, seq, outputHash: sha256(Buffer.from(output)), simulatedCharged,
        ...(meter ? { usage: meter.usage() } : {}),
        settlement: payment ? PAID_SETTLEMENT : 'local-simulation-only',
      }, key);
      // Journal delivery before the buyer sees the receipt, so a crash never loses a delivered job.
      if (billed) await payment.delivered({ jobId: requestHash, receiptId: envelopeID(frame), charged: simulatedCharged });
      // The pass goes out only once the paid job is journaled as delivered.
      if (subscription && !onPass) {
        const pass = issuePass(key, { requestHash, buyer: author, service: offer.body.service, period: offer.body.details.period, now: clock() });
        response.write(encode(pass).toString() + '\n');
      }
      response.end(encode(frame).toString() + '\n');
    } catch {
      cancel();
      response.destroy();
      if (billed && payment.released) await payment.released({ jobId: requestHash }).catch(() => {});
    } finally {
      clearTimeout(lifetime);
      clearTimeout(flushTimer);
      clearTimeout(stopTimer);
      clearInterval(stepTimer);
    }
  }

  const options = { headersTimeout: 2000, requestTimeout: 4000, maxHeaderSize: 8192 };
  const handle = async (req, res) => {
    try {
      // /local/* is operator-only: refuse it from anything but loopback even when bound publicly.
      if (req.url.startsWith('/local/') && !LOOPBACK_ADDRESSES.has(req.socket.remoteAddress)) throw new Rejection(404, 'not_found');
      if (ipLimit && !req.url.startsWith('/local/') && !ipLimit.take(req.socket.remoteAddress)) throw new Rejection(429, 'rate_limited');
      // Public reads (signed listings, referrals, reports) are open to browser pages on other origins, such as the
      // network status page. No credentials are involved, and /local/* never gets this header.
      if (req.method === 'GET' && !req.url.startsWith('/local/')) res.setHeader('access-control-allow-origin', '*');
      if (req.method === 'GET' && req.url === LISTINGS) {
        sendCachedJSON(req, res, ownListings());
      } else if (req.method === 'GET' && req.url === CATALOG) {
        sendJSON(res, 200, localCatalog());
      } else if (directory && req.method === 'GET' && (req.url === MARKET || req.url.startsWith(MARKET + '?'))) {
        const query = new URL(req.url, 'http://local').searchParams;
        sendCachedJSON(req, res, directory.listings({ service: query.get('service') ?? undefined, seller: query.get('seller') ?? undefined }));
      } else if (directory && req.method === 'POST' && req.url === MARKET) {
        let payload;
        try { payload = await readJSON(req, 1024); } catch { throw new Rejection(400, 'invalid_origin'); }
        try { sendJSON(res, 200, await directory.announce(payload)); }
        catch (error) { throw error instanceof MarketRefusal ? new Rejection(error.status, error.message) : error; }
      } else if (referrals && req.method === 'GET' && req.url === REFERRALS) {
        // Only direct, locally pinned records are eligible to be shared. Don't amplify relayed leads.
        sendJSON(res, 200, liveDirect().filter(env => policy.relays(env.publicKey)).slice(0, MAX_REFERRALS_PER_RELAY));
      } else if (referrals && req.method === 'GET' && req.url === LOCAL_REFERRALS) {
        sendJSON(res, 200, currentReferrals(referralBook).filter(env => policy.keeps(env.publicKey)));
      } else if (referrals && req.method === 'GET' && req.url === REPORTS) {
        // Only this node's own shared reports; relayed reports are not amplified further.
        sendJSON(res, 200, currentReports([ownReports]).slice(0, MAX_REPORTS_PER_RELAY));
      } else if ((referrals || reportGossip) && req.method === 'GET' && (req.url === LOCAL_REPORTS || req.url.startsWith(LOCAL_REPORTS + '?'))) {
        // Own, relayed and gossiped reports, optionally only by ?reporter=KEY (repeatable), so the reporters a
        // client trusts are not crowded out of the capped answer by everyone else's reports.
        const reporters = new Set(new URL(req.url, 'http://local').searchParams.getAll('reporter'));
        if (reporters.size > MAX_REPORTER_FILTER) throw new Rejection(400, 'too_many_reporters');
        let gossiped = [];
        try { gossiped = extraReports(); } catch { /* an optional source never breaks /local/reports */ }
        const pick = entries => {
          const out = new Map();
          for (const [rid, report] of entries) if (!reporters.size || reporters.has(report.publicKey)) out.set(rid, report);
          return out;
        };
        sendJSON(res, 200, currentReports([ownReports, ...reportBook.values(), gossiped.map(r => [envelopeID(r), r])].map(pick)));
      } else if (reportGossip && req.method === 'GET' && (req.url === LOCAL_TRUST_LISTS || req.url.startsWith(LOCAL_TRUST_LISTS + '?'))) {
        // Own and gossiped trust lists, one copy each, optionally only by ?curator=KEY (repeatable).
        // Carrying a list never means trusting its curator; without a filter the answer is capped.
        const curators = new URL(req.url, 'http://local').searchParams.getAll('curator');
        let gossiped = [];
        try { gossiped = extraTrustLists(); } catch { /* an optional source never breaks /local/trust-lists */ }
        const seen = new Map();
        const now = clock(), wanted = list => !curators.length || curators.includes(list.publicKey);
        for (const list of liveTrustLists(shareTrustLists)) if (wanted(list)) seen.set(envelopeID(list), list);
        // Gossiped lists were verified on arrival; only expiry can change.
        for (const list of gossiped) if (wanted(list) && list.body?.expiresAt > now) seen.set(envelopeID(list), list);
        sendJSON(res, 200, [...seen.values()].slice(0, MAX_LOCAL_TRUST_LISTS));
      } else if (req.method === 'POST' && req.url === LOCAL_BIDS) {
        // Replaces this node's public bid. Only a bid signed by this node's own key for
        // this origin is accepted, so the endpoint grants no new authority.
        let bid;
        try {
          bid = await readJSON(req, MAX_MESSAGE);
          const body = checkListing(bid, { peer: { id, origin } });
          insist(body.side === 'bid', 'not a bid');
        } catch { throw new Rejection(400, 'invalid_bid'); }
        postedBid = bid;
        publishAfter = 0;
        sendJSON(res, 200, { listingId: envelopeID(bid) });
      } else if (price !== undefined && req.method === 'GET' && req.url === LOCAL_CAPACITY) {
        sendJSON(res, 200, { advertised: advertiseCapacity, ...capacityNow(), running: sim.pending });
      } else if (price !== undefined && req.method === 'POST' && req.url === LOCAL_CAPACITY) {
        // The operator changes capacity while running (#286): { concurrent?, available? } where available is a
        // count of units left to sell or null for no limit. Running jobs keep what they hold.
        let given;
        try {
          given = await readJSON(req, MAX_MESSAGE);
          insist(given && typeof given === 'object' && !Array.isArray(given) && Object.keys(given).length >= 1 &&
            Object.keys(given).every(k => k === 'concurrent' || k === 'available'), 'unknown capacity member');
          if (given.concurrent !== undefined) integer(given.concurrent, 1, MAX_CONCURRENCY, 'max concurrent jobs');
          if (given.available !== undefined && given.available !== null) checkCapacity({ available: given.available });
        } catch { throw new Rejection(400, 'invalid_capacity'); }
        if (given.concurrent !== undefined) sim.concurrency = given.concurrent;
        if (given.available !== undefined) stockLeft = given.available ?? undefined;
        advertiseCapacity = true;
        // An operator's change is published at once.
        publishAfter = 0;
        publications();
        sendJSON(res, 200, { advertised: true, ...capacityNow(), running: sim.pending });
      } else if (claimStore && req.method === 'POST' && req.url === CLAIMS) {
        // A buyer's problem report (#289). Re-sending the same claim is how the buyer asks for the answer.
        let claim;
        try { claim = await readJSON(req, MAX_CLAIM); } catch { throw new Rejection(400, 'invalid_claim'); }
        let answer;
        try {
          answer = takeClaim({ key, book: claimStore, claim, policy: claims.policy, atomsPerCredit: payment ? payment.details.atomsPerCredit : null });
        } catch (error) {
          if (error instanceof ClaimRefusal) throw new Rejection(error.status, error.message);
          throw error;
        }
        if (answer.status === 200) sendJSON(res, 200, answer.resolution);
        else sendJSON(res, 202, { status: 'pending', claimId: envelopeID(claim) });
      } else if (req.method === 'POST' && req.url === JOBS) {
        await runJob(req, res);
      } else {
        throw new Rejection(404, 'not_found');
      }
    } catch (error) {
      if (res.destroyed || res.headersSent) { res.destroy(); return; }
      if (error instanceof Rejection) sendJSON(res, error.status, { error: error.message });
      else sendJSON(res, 500, { error: 'internal_error' });
    }
  };
  const server = tls
    ? createSecureServer({ ...options, ...tls, minVersion: 'TLSv1.3', handshakeTimeout: 3000 }, handle)
    : createServer(options, handle);
  server.setTimeout(adapter === mock ? 8000 : 26000, socket => socket.destroy());
  // Clients keep idle connections for 4 s; the server holds them a little longer so it never closes first.
  server.keepAliveTimeout = 6000;
  const { host, port } = bindAddress(listen);
  // Market directory (spec transport.md#market-directory): market = { deny? } lists strangers' offers on /v1/market.
  const directory = market === undefined ? null : marketDirectory({ self: id, deny: market.deny, keeps: k => policy.keeps(k),
    loopback: host === '127.0.0.1' && publicUrl === undefined });
  const marketTimer = directory ? setInterval(() => void directory.refresh(), 5000) : null;
  marketTimer?.unref();
  const publicBind = host !== '127.0.0.1';
  insist(!publicBind || (tls && publicUrl !== undefined), 'binding beyond loopback requires TLS and a public URL');
  if (publicUrl !== undefined) insist(peerOrigin(publicUrl).startsWith('https://'), 'public URL must be HTTPS');
  server.listen(port, host);
  await once(server, 'listening');
  origin = publicUrl ?? (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address().port;
  publications();
  const interval = setInterval(pull, pullInterval);
  void pull();
  const relayInterval = referrals ? setInterval(pullReferralBatch, 1000) : null;
  if (referrals) void pullReferralBatch();
  return {
    origin, id,
    // This node's own signed listings (re-signed every AD_REFRESH), for other transports to announce.
    listings: () => ownListings(),
    // Publish extra listings this node's key signed elsewhere (e.g. libp2p tunnel offers) on /v1/listings.
    attachOwnListings(source) { insist(typeof source === 'function', 'listing source must be a function'); extraOwn = source; },
    // Add a source of already-verified listings to /local/catalog (never to /v1/referrals).
    attachCatalog(source) { insist(typeof source === 'function', 'catalog source must be a function'); extraCatalog = source; },
    // This node's own shared reports (--share-report) that are still live, for other transports to announce.
    sharedReports: () => currentReports([ownReports]),
    // Add a source of already-verified reports to /local/reports (never to /v1/reports).
    attachReports(source) { insist(typeof source === 'function', 'report source must be a function'); extraReports = source; },
    // This node's own live trust lists (--share-trust-list), for other transports to announce.
    sharedTrustLists: () => liveTrustLists(shareTrustLists),
    // Add a source of already-verified trust lists to /local/trust-lists.
    attachTrustLists(source) { insist(typeof source === 'function', 'trust list source must be a function'); extraTrustLists = source; },
    // Apply a relay/accept policy ({ relays(key), keeps(key) }) to the HTTP referral and report relay (#114).
    attachPolicy: setPolicy,
    // Sign libp2p routes into this node's offer and re-sign it now (#107). Routes mean open admission over libp2p
    // (spec listings.md#libp2p-routes), so the node must take jobs from any key: it needs openAdmission.
    attachRoutes(given) {
      insist(price !== undefined && openAdmission, 'offer routes need a seller offer with open admission');
      routes = [...ownRoutes(given, id)];
      publishAfter = 0;
      return publications();
    },
    stop() {
      clearInterval(interval);
      clearInterval(relayInterval);
      clearInterval(marketTimer);
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
