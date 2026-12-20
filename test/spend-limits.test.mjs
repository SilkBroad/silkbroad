// SPDX-License-Identifier: Apache-2.0
// Buyer spend limits (#108): buy --spend-journal FILE --daily-cap N --seller-daily-cap N, counted per UTC day
// from a local journal; a real receipt from such a buy backs an overcharged report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpendLimits } from '../src/spend-limits.mjs';
import { canonical } from '../src/protocol.mjs';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { withMcp } from '../support/mcp.mjs';

test('daily and per-seller caps count reservations and settle to the charged amount', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-spend-'));
  try {
    let now = Date.parse('2026-12-14T10:00:00Z');
    const limits = new SpendLimits(join(dir, 'spend.sqlite'), { dailyCap: 10, sellerDailyCap: 6, now: () => now });
    assert.equal(limits.room('a'), 6);
    limits.reserve('j1', 'a', 6);
    assert.equal(limits.room('a'), 0);
    assert.equal(limits.room('b'), 4);
    assert.throws(() => limits.reserve('j2', 'a', 1), /daily spend cap reached/);
    limits.settle('j1', 2);
    assert.equal(limits.room('a'), 4);
    limits.reserve('j3', 'b', 4);
    limits.release('j3');
    limits.reserve('j4', 'b', 6);
    assert.equal(limits.room('a'), 2, 'the daily total binds before the seller cap');
    limits.settle('j4', 6);
    limits.release('j4');
    assert.equal(limits.spentToday('b').seller, 6, 'a settled spend is never released');
    now += 24 * 3600 * 1000;
    assert.equal(limits.room('a'), 6, 'a new UTC day starts fresh');
    limits.close();
    const reopened = new SpendLimits(join(dir, 'spend.sqlite'), { dailyCap: 3, now: () => now - 24 * 3600 * 1000 });
    assert.equal(reopened.room('c'), 0, 'the journal outlives the process');
    reopened.close();
    assert.throws(() => new SpendLimits(join(dir, 'x.sqlite')), /daily cap/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('buy enforces --daily-cap and --seller-daily-cap, and its receipt backs an overcharged report', () =>
  withNodes(async ({ buyerOrigin, buyerKey, sellerPeer, competitorPeer, sellerID, competitorID }) => {
    await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length >= 2, 'both offers');
    const dir = await mkdtemp(join(tmpdir(), 'silkbroad-spend-cli-'));
    try {
      const journal = join(dir, 'spend.sqlite');
      const buy = (...caps) => cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer=' + sellerPeer, '--peer=' + competitorPeer,
        '--cap', '10', '--prompt', 'hello', '--spend-journal', journal, ...caps);
      const receiptOf = out => JSON.parse(out.trim().split('\n').at(-1));
      // Seller costs 3, competitor 4. Per-seller cap 5/day: after one buy (3) the seller has 2 left, so the next buy goes to the competitor.
      const first = receiptOf(await buy('--seller-daily-cap', '5', '--daily-cap', '8'));
      assert.equal(first.publicKey, sellerID);
      assert.equal(first.body.simulatedCharged, 3);
      const second = receiptOf(await buy('--seller-daily-cap', '5', '--daily-cap', '8'));
      assert.equal(second.publicKey, competitorID);
      // 7 of 8 spent today: nothing fits any more.
      await assert.rejects(buy('--seller-daily-cap', '5', '--daily-cap', '8'), /daily spend cap reached/);
      await assert.rejects(cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer=' + sellerPeer, '--cap', '10',
        '--prompt', 'hi', '--daily-cap', '8'), /need --spend-journal/);

      // The buyer disputes the seller's charge with that seller-signed receipt.
      await writeFile(join(dir, 'receipt.json'), canonical(first) + '\n');
      const report = JSON.parse(await cli('report', '--key', buyerKey, '--reason', 'overcharged', '--receipt', join(dir, 'receipt.json')));
      assert.equal(report.body.subject, sellerID);
      assert.deepEqual(report.body.receipt, first);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, { competitorPrice: 4 }));

test('mcp takes --spend-journal with --daily-cap and stops at the cap', () =>
  withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length >= 1, 'buyer view');
    const dir = await mkdtemp(join(tmpdir(), 'silkbroad-spend-mcp-'));
    try {
      // Seller costs 3; cap 4 per job, 7 per day: two jobs settle at 3 each, the third has 1 credit of room.
      const caps = journal => ['--spend-journal', join(dir, journal), '--daily-cap', '7'];
      await withMcp(n, 4, async ({ rpc }) => {
        const buy = async () => (await rpc('tools/call', { name: 'buy_inference', arguments: { prompt: 'hi' } })).result;
        assert.equal((await buy()).isError, false);
        assert.equal((await buy()).isError, false);
        const capped = await buy();
        assert.equal(capped.isError, true);
        assert.match(capped.content[0].text, /daily spend cap reached/);
      }, caps('mcp.sqlite'));
    } finally { await rm(dir, { recursive: true, force: true }); }
  }));
