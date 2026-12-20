import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, eventually, ports, start, stopNodes, withNodes } from '../support/local-demo.mjs';
import {
  createLocalPolicy, createReport, createTrustList, currentReports, HIDE_SCORE, MAX_REPORT_TTL, MAX_TRUST_LIST_TTL, MAX_REPORT_BODY, MAX_REPORTS, MAX_REPORTS_PER_RELAY, rankListings, readReports,
} from '../src/moderation.mjs';
import { canonical, envelopeID, publicID, sign } from '../src/protocol.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
test('local policy ignores untrusted, tampered, future and expired reports; respects listing and peer scopes', () => {
  const reporter = key();
  const seller = key();
  const trusted = [publicID(reporter)];
  const ad = sign('listing', { version: 'one' }, seller);
  const refreshed = sign('listing', { version: 'two' }, seller);
  const otherAd = sign('listing', { version: 'one' }, key());
  const t = 10_000;
  const single = createReport(reporter, { subjectType: 'listing', subject: envelopeID(ad), reason: 'fraud' }, t);
  const all = createReport(reporter, { subjectType: 'peer', subject: ad.publicKey, reason: 'fraud' }, t);
  const policy = createLocalPolicy({ reports: [single], trusted, hide: true });
  assert.equal(createLocalPolicy({ reports: [all] })(ad, t), true);
  assert.equal(policy(ad, t - 6), true);
  assert.equal(policy(ad, t), false);
  assert.equal(policy(refreshed, t), true);
  assert.equal(policy(ad, t + MAX_REPORT_TTL), true);
  const blockSeller = createLocalPolicy({ reports: [all], trusted, hide: true });
  assert.equal(blockSeller(refreshed, t), false);
  assert.equal(blockSeller(otherAd, t), true);
  all.body.subject = otherAd.publicKey;
  assert.equal(createLocalPolicy({ reports: [all], trusted, hide: true })(otherAd, t), true);
  assert.equal(blockSeller(otherAd, t), true);
  assert.equal(blockSeller(refreshed, t), false);
  const bad = sign('report', { ...single.body, reason: 'anything-goes' }, reporter);
  assert.equal(createLocalPolicy({ reports: [bad], trusted, hide: true })(ad, t), true);
  assert.throws(() => createLocalPolicy({ reports: Array(65).fill(single), trusted, hide: true }), /too many report files/);
});

test('a signed report can hide an offer and block an automatic purchase without changing either catalog', async () => {
  await withNodes(async n => {
    const dir = await mkdtemp(join(tmpdir(), 'silkbroad-report-'));
    try {
      const file = join(dir, 'report.json');
      await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
      await writeFile(file, await cli('report', '--key', n.buyerKey, '--subject-type', 'peer',
        '--subject=' + n.sellerID, '--reason', 'abuse') + '\n');
      const list = ['list', '--node', n.buyerOrigin, '--report', file];
      const trust = '--trust-reporter=' + n.buyerID;
      assert.equal(JSON.parse(await cli(...list)).length, 1);
      // Without --hide-reported a trusted report only ranks the seller lower; it is still listed.
      assert.equal(JSON.parse(await cli(...list, trust)).length, 1);
      assert.deepEqual(JSON.parse(await cli(...list, trust, '--hide-reported')), []);
      const buy = ['buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
        '--cap', '4', '--prompt', 'Hello'];
      await assert.rejects(cli(...buy, '--report', file, trust, '--hide-reported'), /no live, trusted mock offer/);
      assert.match(await cli(...buy, '--report', file), /"kind":"receipt"/);
      assert.equal(JSON.parse(await cli(...list)).length, 1);
      assert.equal(JSON.parse(await cli('list', '--node', n.sellerOrigin)).length, 1);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

test('relayed reports are bounded: cap, expiry, bad signatures and duplicates are dropped', () => {
  const reporter = key();
  const subject = publicID(key());
  const t = 50_000;
  const good = createReport(reporter, { subjectType: 'peer', subject, reason: 'spam' }, t);
  const low = createReport(reporter, { subjectType: 'peer', subject, reason: 'low-quality' }, t);
  const tampered = { ...good, body: { ...good.body, reason: 'fraud' } };
  const notReport = sign('listing', good.body, reporter);
  const found = readReports([good, good, low, tampered, notReport, null, 'x'], { now: t });
  assert.deepEqual([...found.values()], [good, low]);
  assert.equal(readReports([good], { now: t + MAX_REPORT_TTL }).size, 0);
  assert.throws(() => readReports(Array(MAX_REPORTS_PER_RELAY + 1).fill(good), { now: t }), /too many reports/);
  assert.deepEqual(currentReports([found, found], t + 1), [good, low]);
  assert.deepEqual(currentReports([found], t + MAX_REPORT_TTL), []);
  const many = Array.from({ length: 5 }, () => readReports(Array.from({ length: MAX_REPORTS_PER_RELAY }, () =>
    createReport(key(), { subjectType: 'peer', subject, reason: 'abuse' }, t)), { now: t }));
  assert.equal(currentReports(many, t).length, MAX_REPORTS);
});

test('a buyer filters a seller by a trusted report that reached it only through a neighbor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-report-relay-'));
  const children = [];
  try {
    const binds = await ports(3);
    const [buyer, seller, neighbor] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const reporterKey = join(dir, 'reporter');
    const reporter = await cli('keygen', '--out', reporterKey);
    const reportFile = join(dir, 'report.json');
    await writeFile(reportFile, await cli('report', '--key', reporterKey, '--subject-type', 'peer',
      '--subject=' + seller.id, '--reason', 'fraud') + '\n');
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await assert.rejects(cli('serve', '--bind', neighbor.bind, '--key', neighbor.key, '--peer=' + seller.peer,
      '--share-report', reportFile), /--share-report requires --referrals/);
    await assert.rejects(cli('serve', '--bind', neighbor.bind, '--key', neighbor.key, '--offer', '3', '--gossip-open', '--no-peer-transport'),
      /--no-peer-transport cannot go with/);
    await Promise.all([
      serve(seller, '--offer', '3'),
      serve(neighbor, '--peer=' + seller.peer, '--referrals', '--share-report', reportFile),
      serve(buyer, '--peer=' + seller.peer, '--peer=' + neighbor.peer, '--referrals'),
    ]);
    const list = ['list', '--node', buyer.origin, '--node-reports', '--hide-reported'];
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 1, 'buyer view');
    // Received, but not trusted: nothing is hidden.
    assert.equal(JSON.parse(await cli(...list)).length, 1);
    await eventually(async () => JSON.parse(await cli(...list, '--trust-reporter=' + reporter)).length === 0,
      'relayed trusted report hides the seller', 60);
    assert.equal(JSON.parse(await cli(...list, '--trust-reporter=' + buyer.id)).length, 1);
    await assert.rejects(cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      '--prompt', 'Hello', '--node-reports', '--hide-reported', '--trust-reporter=' + reporter), /no live, trusted mock offer/);
    // The buyer node does not amplify what it received; the neighbor shares only its own report.
    const fromBuyer = await fetch(buyer.origin + '/v1/reports').then(r => r.json());
    assert.deepEqual(fromBuyer, []);
    const fromNeighbor = await fetch(neighbor.origin + '/v1/reports').then(r => r.json());
    assert.equal(fromNeighbor.length, 1);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('a node drops an oversized neighbor report response and keeps a bounded one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-report-size-'));
  const children = [];
  const subject = publicID(key());
  const small = createReport(key(), { subjectType: 'peer', subject, reason: 'abuse' });
  const big = createReport(key(), { subjectType: 'peer', subject, reason: 'fraud' });
  const fakes = [];
  const fake = (body) => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(req.url === '/v1/reports' ? body : '[]');
    });
    server.listen(0, '127.0.0.1');
    fakes.push(server);
    return server;
  };
  const ok = fake(canonical([small]));
  // Valid canonical JSON with a valid report inside; only the byte bound rejects it.
  const huge = fake(canonical([big, 'x'.repeat(MAX_REPORT_BODY)]));
  try {
    await Promise.all(fakes.map(s => once(s, 'listening')));
    const peerOf = s => publicID(key()) + '@http://127.0.0.1:' + s.address().port;
    const [bind] = await ports(1);
    const buyerKey = join(dir, 'buyer');
    await cli('keygen', '--out', buyerKey);
    await start(children, '--bind', bind, '--key', buyerKey, '--referrals', '--peer', peerOf(ok), '--peer', peerOf(huge));
    const seen = await eventually(async () => {
      const rows = await fetch('http://' + bind + '/local/reports').then(r => r.json());
      return rows.length > 0 && rows;
    }, 'bounded report batch', 200);
    await new Promise(r => setTimeout(r, 2200)); // both neighbors polled at least once more
    assert.deepEqual(await fetch('http://' + bind + '/local/reports').then(r => r.json()), [small]);
    assert.deepEqual(seen, [small]);
  } finally {
    await stopNodes(children);
    for (const s of fakes) s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('trusted reports rank instead of hide; a curator trust list counts only when its signer is subscribed', () => {
  const curator = key();
  const reporter = key();
  const other = key();
  const [low, high] = [key(), key()];
  const t = 20_000;
  const cheap = sign('listing', { v: 'cheap' }, low);
  const dear = sign('listing', { v: 'dear' }, high);
  const listings = [cheap, dear];
  const spam = createReport(reporter, { subjectType: 'peer', subject: cheap.publicKey, reason: 'spam' }, t);
  const fraud = createReport(reporter, { subjectType: 'listing', subject: envelopeID(cheap), reason: 'fraud' }, t);
  const list = createTrustList(curator, [publicID(reporter)], t, 3600);
  const base = createLocalPolicy({ reports: [spam, fraud] });
  assert.deepEqual(rankListings(listings, base, t), listings);
  const direct = createLocalPolicy({ reports: [spam, fraud], trusted: [publicID(reporter)] });
  // One reporter counts once, by its worst report.
  assert.equal(direct.score(cheap, t), -2);
  assert.equal(direct(cheap, t), true);
  assert.deepEqual(rankListings(listings, direct, t), [dear, cheap]);
  const curated = createLocalPolicy({ reports: [spam, fraud], curators: [publicID(curator)], trustLists: [list] });
  assert.deepEqual(rankListings(listings, curated, t), [dear, cheap]);
  // The same list without subscribing to its signer, or after it expires, changes nothing.
  assert.deepEqual(rankListings(listings, createLocalPolicy({ reports: [spam, fraud], curators: [publicID(other)], trustLists: [list] }), t), listings);
  assert.deepEqual(rankListings(listings, curated, t + 3600), listings);
  const forged = { ...list, body: { ...list.body, trusted: [publicID(other)] } };
  assert.deepEqual(rankListings(listings, createLocalPolicy({ reports: [spam], curators: [publicID(curator)], trustLists: [forged] }), t), listings);
  // Hiding is opt-in and needs a severe report (or two mild ones).
  const hideMild = createLocalPolicy({ reports: [spam], trusted: [publicID(reporter)], hide: true });
  assert.deepEqual(rankListings(listings, hideMild, t), [dear, cheap]);
  const hideSevere = createLocalPolicy({ reports: [fraud], curators: [publicID(curator)], trustLists: [list], hide: true });
  assert.deepEqual(rankListings(listings, hideSevere, t), [dear]);
  assert.equal(HIDE_SCORE, -2);
  assert.throws(() => createTrustList(curator, [], t), /invalid trust list/);
  assert.throws(() => createTrustList(curator, [publicID(reporter), publicID(reporter)], t), /duplicate key/);
  assert.throws(() => createTrustList(curator, [publicID(reporter)], t, MAX_TRUST_LIST_TTL + 1), /expiresAt/);
});

test('list and buy follow a trust list loaded from a file; removing it restores price order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-trust-list-'));
  const children = [];
  try {
    const binds = await ports(3);
    const [buyer, cheap, dear] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const [curatorKey, reporterKey] = [join(dir, 'curator'), join(dir, 'reporter')];
    const curator = await cli('keygen', '--out', curatorKey);
    const reporter = await cli('keygen', '--out', reporterKey);
    const reportFile = join(dir, 'report.json');
    const listFile = join(dir, 'trust-list.json');
    await writeFile(reportFile, await cli('report', '--key', reporterKey, '--subject-type', 'peer',
      '--subject=' + cheap.id, '--reason', 'low-quality') + '\n');
    await writeFile(listFile, await cli('trust-list', '--key', curatorKey, '--trust=' + reporter, '--ttl-days', '7') + '\n');
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(cheap, '--offer', '2', '--peer=' + buyer.peer), serve(dear, '--offer', '3', '--peer=' + buyer.peer),
      serve(buyer, '--peer=' + cheap.peer, '--peer=' + dear.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 2, 'buyer view');
    const sellers = async (...extra) => JSON.parse(await cli('list', '--node', buyer.origin, '--report', reportFile, ...extra))
      .map(listing => listing.publicKey);
    const subscribed = ['--trust-list', listFile, '--trust-curator=' + curator];
    const ranked = await sellers(...subscribed);
    assert.deepEqual(ranked, [dear.id, cheap.id]);
    assert.deepEqual(await sellers('--trust-list', listFile), (await sellers()));
    const buy = ['buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + cheap.peer, '--peer=' + dear.peer,
      '--cap', '4', '--prompt', 'Hello', '--report', reportFile];
    const seller = out => out.trim().split('\n').map(line => JSON.parse(line)).at(-1).publicKey;
    assert.equal(seller(await cli(...buy)), cheap.id);
    assert.equal(seller(await cli(...buy, ...subscribed)), dear.id);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('trusted reviewer attestations raise or lower a seller once per reviewer', () => {
  const [reviewer, stranger, low, high] = [key(), key(), key(), key()];
  const t = 30_000;
  const cheap = sign('listing', { v: 'cheap' }, low);
  const dear = sign('listing', { v: 'dear' }, high);
  const listings = [cheap, dear];
  const hash = 'a'.repeat(64);
  const verdict = (signer, seller, passes) => sign('attestation', {
    receiptId: hash, seller: publicID(seller), requestHash: hash, outputHash: hash,
    method: 'json-object-v1', passes, score: null, evidence: null,
  }, signer);
  const pass = verdict(reviewer, high, true);
  const trusted = [publicID(reviewer)];
  assert.deepEqual(rankListings(listings, createLocalPolicy({ attestations: [pass] }), t), listings);
  const reviewed = createLocalPolicy({ attestations: [pass, verdict(reviewer, high, true)], trusted });
  assert.equal(reviewed.score(dear, t), 1);
  assert.deepEqual(rankListings(listings, reviewed, t), [dear, cheap]);
  // A failing review counts as -1 and wins over the same reviewer's pass.
  const failed = createLocalPolicy({ attestations: [pass, verdict(reviewer, high, false)], trusted });
  assert.equal(failed.score(dear, t), -1);
  // A pass offsets one mild report; untrusted, tampered and self-signed attestations change nothing.
  const spam = createReport(reviewer, { subjectType: 'peer', subject: dear.publicKey, reason: 'spam' }, t);
  assert.equal(createLocalPolicy({ reports: [spam], attestations: [pass], trusted }).score(dear, t), 0);
  const tampered = { ...pass, body: { ...pass.body, seller: publicID(low) } };
  const self = verdict(high, high, true);
  const ignored = createLocalPolicy({ attestations: [verdict(stranger, high, true), tampered, self], trusted: [...trusted, publicID(high)] });
  assert.equal(ignored.score(dear, t), 0);
  assert.equal(ignored.score(cheap, t), 0);
  // A curator's trust list can name reviewers too.
  const curator = key();
  const list = createTrustList(curator, trusted, t, 3600);
  assert.equal(createLocalPolicy({ attestations: [pass], curators: [publicID(curator)], trustLists: [list] }).score(dear, t), 1);
  assert.throws(() => createLocalPolicy({ attestations: Array(65).fill(pass) }), /too many attestation files/);
});

test('a trusted reviewer attestation file reorders list and buy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-review-rank-'));
  const children = [];
  try {
    const binds = await ports(3);
    const [buyer, cheap, dear] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const reviewerKey = join(dir, 'reviewer');
    const reviewer = await cli('keygen', '--out', reviewerKey);
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(cheap, '--offer', '2', '--peer=' + buyer.peer), serve(dear, '--offer', '3', '--peer=' + buyer.peer),
      serve(buyer, '--peer=' + cheap.peer, '--peer=' + dear.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 2, 'buyer view');
    const request = join(dir, 'job.json'), receipt = join(dir, 'receipt.json'), output = join(dir, 'output.txt');
    const buy = ['buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + cheap.peer, '--peer=' + dear.peer,
      '--cap', '4', '--prompt', 'Hello'];
    const frames = (await cli(...buy, '--job-out', request)).trim().split('\n').map(line => JSON.parse(line));
    const terminal = frames.pop();
    assert.equal(terminal.publicKey, cheap.id);
    await writeFile(receipt, JSON.stringify(terminal) + '\n');
    await writeFile(output, frames.map(f => f.body.text).join(''));
    const failed = join(dir, 'attestation.json');
    await writeFile(failed, await cli('attest', '--key', reviewerKey, '--seller=' + cheap.id, '--receipt', receipt,
      '--request', request, '--output', output, '--method', 'tone-v1', '--fail'));
    const sellers = async (...extra) => JSON.parse(await cli('list', '--node', buyer.origin, '--attestation', failed, ...extra))
      .map(listing => listing.publicKey);
    // Untrusted, the attestation changes nothing; trusted, the failed review puts the cheaper seller last.
    assert.deepEqual(await sellers(), JSON.parse(await cli('list', '--node', buyer.origin)).map(listing => listing.publicKey));
    assert.deepEqual(await sellers('--trust-reporter=' + reviewer), [dear.id, cheap.id]);
    const seller = out => out.trim().split('\n').map(line => JSON.parse(line)).at(-1).publicKey;
    assert.equal(seller(await cli(...buy, '--attestation', failed, '--trust-reporter=' + reviewer)), dear.id);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('/local/reports filters by reporter, so trusted reports are not crowded out by strangers', async () => {
  const { startNode } = await import('../src/node.mjs');
  const { getJSON, LOCAL_REPORTS } = await import('../src/transport.mjs');
  const { MAX_REPORTER_FILTER, trustedReporters } = await import('../src/moderation.mjs');
  const subject = publicID(key()), trustedReporter = key(), curator = key(), listed = key();
  const strangers = Array.from({ length: MAX_REPORTS + 10 }, () => createReport(key(), { subjectType: 'peer', subject, reason: 'spam' }));
  const mine = createReport(trustedReporter, { subjectType: 'peer', subject, reason: 'fraud' });
  const fromList = createReport(listed, { subjectType: 'peer', subject, reason: 'abuse' });
  const node = await startNode({ key: key(), listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5, reportGossip: true });
  try {
    node.attachReports(() => [...strangers, mine, fromList]);
    const all = await getJSON(node.origin, LOCAL_REPORTS);
    assert.equal(all.length, MAX_REPORTS, 'unfiltered answer is capped');
    assert.ok(!all.some(r => envelopeID(r) === envelopeID(mine)), 'trusted report crowded out without a filter');
    const query = [trustedReporter, listed].map(k => 'reporter=' + encodeURIComponent(publicID(k))).join('&');
    const picked = await getJSON(node.origin, LOCAL_REPORTS + '?' + query);
    assert.deepEqual(picked.map(envelopeID).sort(), [mine, fromList].map(envelopeID).sort());
    const tooMany = Array.from({ length: MAX_REPORTER_FILTER + 1 }, () => 'reporter=' + encodeURIComponent(publicID(key()))).join('&');
    const refused = await fetch(node.origin + LOCAL_REPORTS + '?' + tooMany);
    assert.equal(refused.status, 400);
    // The keys a client asks for: its own trusted reporters plus those on lists by curators it names.
    const list = createTrustList(curator, [publicID(listed)]);
    const forged = createTrustList(key(), [publicID(key())]);
    const keys = trustedReporters({ trusted: [publicID(trustedReporter)], curators: [publicID(curator)], trustLists: [list, forged] });
    assert.deepEqual([...keys].sort(), [publicID(trustedReporter), publicID(listed)].sort());
  } finally { await node.stop(); }
});

test('overcharged reports carry the seller-signed receipt and rank the seller as mild (#108)', async () => {
  const reporter = key(), seller = key(), other = key();
  const t = 20_000;
  const receipt = sign('receipt', {
    requestHash: 'a'.repeat(64), seq: 3, outputHash: 'b'.repeat(64), simulatedCharged: 90,
    usage: { per: 'second', quantity: 90 }, settlement: 'local-simulation-only',
  }, seller);
  const report = createReport(reporter, { subjectType: 'peer', subject: receipt.publicKey, reason: 'overcharged', receipt }, t);
  const ad = sign('listing', { version: 'one' }, seller);
  const policy = createLocalPolicy({ reports: [report], trusted: [publicID(reporter)], hide: true });
  assert.equal(policy.score(ad, t), -1);
  assert.equal(policy(ad, t), true);
  assert.equal(readReports([report], { now: t }).size, 1);
  // The receipt must be signed by the reported seller, and only overcharged reports carry one.
  assert.throws(() => createReport(reporter, { subjectType: 'peer', subject: publicID(other), reason: 'overcharged', receipt }, t), /unexpected signer/);
  assert.throws(() => createReport(reporter, { subjectType: 'peer', subject: receipt.publicKey, reason: 'overcharged' }, t), /unexpected or missing fields/);
  assert.throws(() => createReport(reporter, { subjectType: 'peer', subject: receipt.publicKey, reason: 'fraud', receipt }, t), /unexpected or missing fields/);
  assert.throws(() => createReport(reporter, { subjectType: 'listing', subject: envelopeID(ad), reason: 'overcharged', receipt }, t), /names the seller/);
  const forged = { ...receipt, body: { ...receipt.body, simulatedCharged: 900 } };
  assert.throws(() => createReport(reporter, { subjectType: 'peer', subject: receipt.publicKey, reason: 'overcharged', receipt: forged }, t), /invalid signature/);

  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-overcharged-'));
  try {
    await writeFile(join(dir, 'receipt.json'), canonical(receipt) + '\n');
    await cli('keygen', '--out', join(dir, 'reporter.key'));
    const line = await cli('report', '--key', join(dir, 'reporter.key'), '--reason', 'overcharged', '--receipt', join(dir, 'receipt.json'));
    const signed = JSON.parse(line);
    assert.equal(signed.body.subject, receipt.publicKey);
    assert.equal(signed.body.subjectType, 'peer');
    assert.deepEqual(signed.body.receipt, receipt);
    await assert.rejects(cli('report', '--key', join(dir, 'reporter.key'), '--reason', 'spam', '--receipt', join(dir, 'receipt.json')), /overcharged needs --receipt/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
