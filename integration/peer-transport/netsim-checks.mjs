import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from './netsim.mjs';

test('1,000 simulated nodes: listings converge in seconds, forged listings never land, buyers find sellers', () => {
  const report = simulate({ nodes: 1000, sample: 100, duration: 1200, seed: 7 });
  console.log(JSON.stringify(report));
  assert.equal(report.spamNodes, 10);
  assert.ok(report.sellers > 50);
  assert.equal(report.convergenceSeconds.listingsNeverAt99, 0);
  assert.ok(report.convergenceSeconds.p95to99 < 5, 'p95 time to reach 99% of nodes');
  assert.equal(report.spam.accepted, 0);
  assert.ok(report.spam.rejected > 0);
  assert.ok(report.buyersFindingSeller >= 0.95);
  assert.ok(report.catalogBytesPerNode.p50 > 0 && report.catalogBytesPerNode.sampledNodes > 50);
});

test('same seed, same network; misbehaving nodes cost honest nodes bandwidth but not reach', () => {
  const quiet = simulate({ nodes: 200, spamShare: 0, duration: 300, seed: 3, start: 2e9 });
  const noisy = simulate({ nodes: 200, spamShare: 0.05, duration: 300, seed: 3, start: 2e9 });
  assert.equal(quiet.spam.sent, 0);
  assert.ok(noisy.spam.bytesPerHonestNodePerHour > 0 && noisy.spam.accepted === 0);
  assert.ok(noisy.buyersFindingSeller >= 0.95 && quiet.buyersFindingSeller >= 0.95);
  const again = simulate({ nodes: 200, spamShare: 0.05, duration: 300, seed: 3, start: 2e9 });
  assert.deepEqual({ ...again, wallSeconds: 0 }, { ...noisy, wallSeconds: 0 });
});

test('discovery (#260): 1,000 nodes bootstrapped from 3 hubs keep gossiping after every hub stops', () => {
  const report = simulate({ nodes: 1000, sample: 100, duration: 1500, seed: 7, hubs: 3, hubsStopAt: 300 });
  console.log(JSON.stringify(report.afterHubs));
  assert.equal(report.afterHubs.stoppedAt, 300);
  assert.ok(report.afterHubs.listingsMeasured > 50, 'listings published after the hubs stopped');
  assert.equal(report.afterHubs.listingsNeverAt95, 0);
  assert.ok(report.afterHubs.maxTo95 < 10, 'every new listing reaches 95% of nodes in under 10 s');
  assert.equal(report.spam.accepted, 0);
  assert.ok(report.buyersFindingSeller >= 0.95);
});
