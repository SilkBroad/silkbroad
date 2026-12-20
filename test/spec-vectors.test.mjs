// SPDX-License-Identifier: Apache-2.0
// The node's own validators against the vendored SilkBroad/spec test vectors (version in SPEC_VERSION).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkJob, checkListing, decode, envelopeID, encode, libp2pPeerID, offerRoutes, ownRoutes, sign, verify } from '../src/protocol.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { checkAttestation, checkReceipt } from '../src/verification.mjs';
import { checkReport, checkSignedTrustList } from '../src/moderation.mjs';
import { checkPass } from '../src/passes.mjs';
import { checkClaim, checkResolution } from '../src/claims.mjs';
import { checkCharge } from '../src/metering.mjs';
import { JOB_PROTOCOL, JOB_PROTOCOLS } from '../src/transport.mjs';

const dir = new URL('./spec-vectors/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('index.json', dir), 'utf8'));
const { now, keys } = index;
const env = {};
for (const v of index.valid) {
  const e = decode(readFileSync(new URL(v.file, dir)), v.limit);
  assert.equal(envelopeID(e), v.id, v.file);
  env[v.file.replace(/^valid\/\d+-|\.json$/g, '')] = e;
}

test('spec vectors: the node accepts every valid envelope', () => {
  checkListing(env['listing-offer-fixed'], { now });
  checkListing(env['listing-offer-metered'], { now });
  checkListing(env['listing-bid'], { now });
  checkJob(env['job-inline'], keys.seller, now);
  checkJob(env['job-detached'], keys.seller, now);
  for (const k of ['chunk-0', 'chunk-1', 'chunk-2']) verify(env[k], 'chunk', keys.seller);
  verify(env['usage-session'], 'usage', keys.seller);
  const receipt = checkReceipt(env['receipt-metered'], keys.seller);
  checkCharge(receipt, env['listing-offer-metered'].body.terms, env['job-inline'].body.maxCredits);
  checkPass(env.pass, { seller: keys.seller, buyer: keys.buyer, service: 'inference/prompt-v1', now });
  checkReport(env['report-overcharged'], now);
  checkSignedTrustList(env['trust-list'], now);
  checkAttestation({ verifier: keys.reviewer, seller: keys.seller, receipt: env['receipt-metered'], attestation: env.attestation });
  // Tunnel delivery (spec v1.1.0): offer, job (tunnel jobs may live up to 600 s), receipt charged per KiB.
  checkListing(env['listing-offer-tunnel'], { now });
  // Seller capacity (#286): concurrent jobs and units left to sell.
  assert.deepEqual(checkListing(env['listing-offer-capacity'], { now }).details.capacity, { concurrent: 8, available: 500 });
  checkJob(env['job-tunnel'], keys.seller, now, 600);
  const tunnelReceipt = checkReceipt(env['receipt-tunnel'], keys.seller);
  checkCharge(tunnelReceipt, env['listing-offer-tunnel'].body.terms, env['job-tunnel'].body.maxCredits);
  // Offer with libp2p routes (spec v1.1.0, vector 18): both routes end in the signer's peer ID.
  checkListing(env['listing-offer-routes'], { now });
  assert.deepEqual(offerRoutes(env['listing-offer-routes']), env['listing-offer-routes'].body.details.routes);
  // Subscription offer with a fair-use cap (spec v1.1.0, vector 19).
  assert.equal(checkListing(env['listing-offer-subscription'], { now }).details.passJobs, 100);
  // Paid offer that also takes review escrow (spec v1.1.0, vector 21); integration/testnet-payment checks its terms.
  assert.equal(checkListing(env['listing-offer-escrow'], { now }).details.payment.escrow.maxSeconds, 86400);
  // Problem reports and refunds (#289, vectors 23-30): offer policy, claims, resolutions, unresolved-claim report.
  const claimsOffer = checkListing(env['listing-offer-claims'], { now });
  assert.deepEqual(claimsOffer.details.claims, { window: 604800, refund: 'full' });
  checkJob(env['job-paid'], keys.seller, now);
  checkReceipt(env['receipt-paid'], keys.seller, { paid: true });
  checkClaim(env['claim-wrong-output'], { seller: keys.seller, atomsPerCredit: claimsOffer.details.payment.atomsPerCredit, now });
  checkResolution(env['resolution-refunded'], env['claim-wrong-output']);
  checkClaim(env['claim-report-only'], { seller: keys.seller, atomsPerCredit: null, now });
  checkResolution(env['resolution-none'], env['claim-report-only']);
  checkReport(env['report-unresolved-claim'], now);
});

test('passJobs: 1 to 1,000,000, integers only, only on per-period offers', () => {
  const offer = env['listing-offer-subscription'];
  const { privateKey } = generateKeyPairSync('ed25519');
  const resign = (details, terms = offer.body.terms) =>
    decode(encode(sign('listing', { ...offer.body, terms, details: { ...offer.body.details, ...details } }, privateKey)));
  for (const passJobs of [1, 1_000_000]) checkListing(resign({ passJobs }), { now });
  for (const passJobs of [0, 1_000_001, -3, '100']) assert.throws(() => checkListing(resign({ passJobs }), { now }), /passJobs/);
  assert.throws(() => checkListing(resign({}, { ...offer.body.terms, per: 'job' }), { now }), /per-period/);
});

test('libp2p routes: peer ID, foreign routes dropped, malformed routes rejected', () => {
  const offer = env['listing-offer-routes'];
  const seller = libp2pPeerID(keys.seller);
  assert.equal(seller, offer.body.details.routes[0].split('/p2p/').at(-1));
  assert.match(seller, /^12D3KooW/);
  assert.notEqual(libp2pPeerID(keys.buyer), seller);
  const { privateKey } = generateKeyPairSync('ed25519');
  const resign = details => {
    const body = { ...offer.body, details: { ...offer.body.details, ...details } };
    return decode(encode(sign('listing', body, privateKey)));
  };
  // Signed by another key: the routes name the old seller, so they are dropped and the offer stays.
  const foreign = resign({});
  checkListing(foreign, { now });
  assert.deepEqual(offerRoutes(foreign), []);
  const mine = `/ip4/192.0.2.1/tcp/4001/p2p/${libp2pPeerID(foreign.publicKey)}`;
  assert.deepEqual(offerRoutes(resign({ routes: [mine, offer.body.details.routes[0]] })), [mine]);
  assert.deepEqual(ownRoutes([mine], foreign.publicKey), [mine]);
  assert.throws(() => ownRoutes([offer.body.details.routes[0]], foreign.publicKey), /own peer ID/);
  for (const routes of [[], 'x', [mine, mine], [mine, mine + '1', mine + '2', mine + '3', mine + '4'], ['not a multiaddr'],
    [`/ip4/1.2.3.4/tcp/1/p2p/${'z'.repeat(250)}`], [`/ip4/1.2.3.4/tcp/1/p2p/0OIl`]]) {
    assert.throws(() => checkListing(resign({ routes }), { now }), /route/, JSON.stringify(routes).slice(0, 60));
  }
});

test('spec vectors: the node rejects every invalid envelope', () => {
  for (const v of index.invalid) {
    assert.throws(() => {
      const e = decode(readFileSync(new URL(v.file, dir)));
      verify(e, e.kind);
      checkListing(e, { now });
    }, undefined, v.file);
  }
});

// #242: the libp2p job stream is the neutral name; the node still serves the deprecated ones the spec lists.
test('spec vectors: libp2p job stream names', () => {
  assert.equal(JOB_PROTOCOL, index.protocols.job);
  for (const [name, { use }] of Object.entries(index.protocols.deprecated)) {
    assert.equal(use, JOB_PROTOCOL);
    assert.ok(JOB_PROTOCOLS.includes(name), name);
  }
});
