import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { clock, publicID, sign } from '../src/protocol.mjs';
import { currentReferrals, readReferrals } from '../src/referrals.mjs';
import { LISTINGS, REFERRALS, sendJSON } from '../src/transport.mjs';

const makeKey = () => generateKeyPairSync('ed25519').privateKey;
function listing(key, origin, now = clock()) {
  return sign('listing', {
    side: 'offer', service: 'inference/mock-v1', origin,
    details: { model: 'mock-echo', execution: 'mock' },
    terms: { unit: 'simulated-credit/job', price: 3 }, issuedAt: now, expiresAt: now + 30,
  }, key);
}

test('referrals keep original signatures and expiries, deduplicate, and cap relay batches', () => {
  const now = 1000, key = makeKey(), origin = 'http://127.0.0.1:45000';
  const good = listing(key, origin, now);
  const modified = { ...good, body: { ...good.body, origin: 'http://127.0.0.1:45001' } };
  const rows = [good, good, modified, listing(key, 'http://example.com:443', now), listing(key, origin, now - 30)];
  const found = readReferrals(rows, { now });
  assert.deepEqual([...found.values()], [good]);
  assert.equal(readReferrals(rows, { now, excluded: new Set([good.publicKey]) }).size, 0);
  const byNeighbor = new Map([[1, found], [2, found]]);
  assert.deepEqual(currentReferrals(byNeighbor, now + 20), [good]);
  assert.deepEqual(currentReferrals(byNeighbor, now + 30), []);
  assert.throws(() => readReferrals(Array(9).fill(good), { now }), /too many referrals/);
});

test('two independently operated neighbor views can refer a buyer to sellers without importing trust', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-referrals-'));
  const children = [];
  try {
    const binds = await ports(5);
    const roles = await Promise.all(binds.map(async (bind, i) => {
      const key = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', key);
      return { bind, origin, key, id, peer: id + '@' + origin };
    }));
    const [buyer, east, west, offerEast, offerWest] = roles;
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(offerEast, '--offer', '3'),
      serve(offerWest, '--offer', '2'),
      serve(east, '--peer=' + offerEast.peer, '--referrals'),
      serve(west, '--peer=' + offerWest.peer, '--referrals'),
      serve(buyer, '--peer=' + east.peer, '--peer=' + west.peer, '--referrals'),
    ]);
    const leads = await eventually(async () => {
      const rows = JSON.parse(await cli('discover', '--node', buyer.origin));
      return rows.length === 2 && rows;
    }, 'two independent referrals', 200);
    assert.deepEqual(new Set(leads.map(r => r.publicKey)), new Set([offerEast.id, offerWest.id]));
    assert.deepEqual(JSON.parse(await cli('list', '--node', buyer.origin)), []);
    await assert.rejects(cli('buy', '--node', buyer.origin, '--key', buyer.key,
      '--peer=' + offerWest.peer, '--cap', '4', '--prompt', 'synthetic only'), /no live, trusted/);
    await assert.rejects(cli('discover', '--node', offerWest.origin), /unexpected catalog HTTP response/);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('a signed lead never triggers outbound traffic to the advertised address', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-referral-isolation-'));
  const children = [];
  const lead = makeKey(), relay = makeKey();
  let probeRequests = 0;
  const probe = createServer((_req, res) => { probeRequests++; res.end(); });
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const probeOrigin = 'http://127.0.0.1:' + probe.address().port;
  const neighbor = createServer((req, res) => sendJSON(res, 200,
    req.url === REFERRALS ? [listing(lead, probeOrigin)] : req.url === LISTINGS ? [] : {}));
  neighbor.listen(0, '127.0.0.1'); await once(neighbor, 'listening');
  try {
    const key = join(dir, 'buyer');
    await cli('keygen', '--out', key);
    const buyer = await start(children, '--key', key, '--peer',
      publicID(relay) + '@http://127.0.0.1:' + neighbor.address().port, '--referrals');
    await eventually(async () => JSON.parse(await cli('discover', '--node', buyer.origin)).length,
      'expected signed referral', 100);
    await sleep(1100); // span another discovery poll and several direct polls
    assert.equal(probeRequests, 0);
  } finally {
    await stopNodes(children);
    for (const server of [neighbor, probe]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(dir, { recursive: true, force: true });
  }
});
