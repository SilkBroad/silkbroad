import test from 'node:test';
import assert from 'node:assert/strict';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { loadKey, parsePeer } from '../src/protocol.mjs';
import { Rejection, Simulation } from '../src/simulation.mjs';

const busy = error => error instanceof Rejection && error.status === 429;

test('replay bookkeeping sustains 30 jobs/s for 60 s with 30 s job lifetimes and no busy refusals', () => {
  const sim = new Simulation();
  let refused = 0, served = 0, peak = 0;
  for (let now = 1_000; now < 1_060; now += 1) {
    for (let i = 0; i < 30; i += 1) {
      const id = now + ':' + i;
      try { sim.reserve(id, now + 30, 3, 4, now); sim.complete(id); served += 1; }
      catch (error) { if (!busy(error)) throw error; refused += 1; }
    }
    peak = Math.max(peak, sim.size);
  }
  assert.equal(refused, 0);
  assert.equal(served, 1_800);
  // Expired records are evicted in expiry order: about 31 s of jobs are ever held.
  assert.ok(peak <= 31 * 30, 'peak ' + peak);
});

test('replay records stay until expiry, pending jobs count against concurrency until they end', () => {
  const sim = new Simulation({ concurrency: 2, maxSeen: 10 });
  sim.reserve('a', 110, 1, 1, 100);
  sim.reserve('b', 105, 1, 1, 100);
  assert.throws(() => sim.reserve('c', 130, 1, 1, 100), busy);
  sim.cancel('b');
  sim.reserve('c', 130, 1, 1, 101);
  assert.throws(() => sim.reserve('b', 130, 1, 1, 104), /replay/);
  sim.complete('c');
  // 'a' is still pending past its expiry: it stays reserved and counted until it completes.
  sim.reserve('d', 140, 1, 1, 120);
  assert.equal(sim.pending, 2);
  assert.equal(sim.size, 3); // b evicted; a (overdue, pending), c and d held
  assert.throws(() => sim.reserve('e', 140, 1, 1, 120), busy);
  assert.equal(sim.complete('a'), 1);
  sim.reserve('e', 140, 1, 1, 131); // evicts a (overdue, now completed) and c (expired)
  assert.equal(sim.size, 2);
  assert.throws(() => sim.reserve('d', 150, 1, 1, 131), /replay/);
  assert.throws(() => sim.reserve('f', 150, 2, 1, 131), /price_above_cap/);
});

test('maxSeen remains a memory bound', () => {
  const sim = new Simulation({ concurrency: 10, maxSeen: 3 });
  for (const id of ['a', 'b', 'c']) { sim.reserve(id, 200, 1, 1, 100); sim.complete(id); }
  assert.throws(() => sim.reserve('d', 200, 1, 1, 100), busy);
  sim.reserve('d', 300, 1, 1, 200);
});

test('serve --max-concurrent: one seller serves 700 jobs over HTTP without a busy refusal', async () => {
  await assert.rejects(cli('serve', '--key', 'unused', '--max-concurrent', 'many'), /invalid --max-concurrent/);
  await withNodes(async n => {
    const [offer] = await eventually(async () => {
      const rows = JSON.parse(await cli('list', '--node', n.buyerOrigin));
      return rows.length && rows;
    }, 'live offer');
    const peer = parsePeer(n.sellerPeer);
    const key = loadKey(n.buyerKey);
    let next = 0, ok = 0;
    const failures = [];
    // 8 in flight at once: above the old fixed limit of 4, and 700 > the old 512-record ceiling.
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < 700) {
        next += 1;
        try {
          const result = await requestJob(peer, offer, makeJob(offer, key, 3, { prompt: 'load' }));
          assert.equal(result.output, 'mock: load');
          ok += 1;
        } catch (error) { failures.push(error.message); }
      }
    }));
    assert.deepEqual(failures.slice(0, 3), []);
    assert.equal(ok, 700);
  }, { sellerArgs: ['--max-concurrent', '8'] });
});
