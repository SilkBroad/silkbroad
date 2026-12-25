import test from 'node:test';
import assert from 'node:assert/strict';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withMcp } from '../support/mcp.mjs';
import { checkReport } from '../src/moderation.mjs';
import { clock, encode, loadKey, sign } from '../src/protocol.mjs';

const call = async (rpc, name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;

test('silkbroad mcp lists tools, lists offers, buys inference and returns the signed receipt', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    await withMcp(n, 4, async ({ rpc, notify, raw }) => {
      const init = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: 'test', version: '0' } })).result;
      assert.equal(init.protocolVersion, '2025-06-18');
      assert.equal(init.serverInfo.name, 'silkbroad');
      notify('notifications/initialized');
      const { tools } = (await rpc('tools/list')).result;
      assert.deepEqual(tools.map(t => t.name), ['list_offers', 'buy_inference', 'buy_service', 'search_market', 'post_bid', 'list_bids', 'report_seller', 'get_budget', 'search_x402', 'get_receipt']);

      const listed = await call(rpc, 'list_offers');
      assert.equal(listed.isError, false);
      assert.deepEqual(listed.structuredContent.offers.map(o => [o.model, o.price, o.seller]), [['mock-echo', 3, n.sellerID]]);

      const bought = await call(rpc, 'buy_inference', { prompt: 'Hello agent' });
      assert.equal(bought.isError, false);
      assert.equal(bought.structuredContent.output, 'mock: Hello agent');
      assert.equal(bought.structuredContent.price, 3);
      // The offer the job was signed for, as list_offers named it (gateway silkbroad.listingId/price).
      assert.equal(bought.structuredContent.listing_id, listed.structuredContent.offers[0].listing_id);
      assert.equal(bought.structuredContent.offer_price, 3);
      assert.deepEqual(JSON.parse(bought.content[0].text), bought.structuredContent);

      const receipt = await call(rpc, 'get_receipt', { receipt_hash: bought.structuredContent.receipt_hash });
      assert.equal(receipt.structuredContent.receipt.publicKey, n.sellerID);
      assert.equal(receipt.structuredContent.receipt.body.simulatedCharged, 3);

      // #230: a signed report about that seller, with the receipt as evidence when overcharged.
      const reported = await call(rpc, 'report_seller', { receipt_hash: bought.structuredContent.receipt_hash, reason: 'overcharged' });
      assert.equal(reported.isError, false, reported.content[0].text);
      const { report } = reported.structuredContent;
      assert.equal(report.publicKey, n.buyerID);
      const body = checkReport(report);
      assert.deepEqual([body.subjectType, body.subject, body.reason], ['peer', n.sellerID, 'overcharged']);
      assert.deepEqual(body.receipt, receipt.structuredContent.receipt);
      const spam = (await call(rpc, 'report_seller', { receipt_hash: bought.structuredContent.receipt_hash, reason: 'spam' })).structuredContent;
      assert.equal(checkReport(spam.report).receipt, undefined);
      assert.equal((await call(rpc, 'report_seller', { receipt_hash: bought.structuredContent.receipt_hash, reason: 'meh' })).isError, true);
      assert.equal((await call(rpc, 'report_seller', { receipt_hash: 'f'.repeat(64), reason: 'spam' })).isError, true);

      // #238: without a spend journal the budget is the per-job cap and this session's totals.
      const budget = await call(rpc, 'get_budget');
      assert.equal(budget.isError, false);
      assert.deepEqual(budget.structuredContent, { cap: 4, session: { spent: 3, purchases: 1 } });
      assert.equal((await call(rpc, 'get_budget', { cap: 1 })).isError, true);

      const tooCheap = await call(rpc, 'buy_inference', { prompt: 'x', max_price: 2 });
      assert.equal(tooCheap.isError, true);
      assert.match(tooCheap.content[0].text, /above the cap 2/);
      assert.equal((await call(rpc, 'buy_inference', { prompt: 'x', max_price: 9 })).isError, true);
      assert.equal((await call(rpc, 'buy_inference', { prompt: 'x', model: 'nope' })).isError, true);
      assert.equal((await call(rpc, 'get_receipt', { receipt_hash: 'f'.repeat(64) })).isError, true);
      assert.equal((await rpc('tools/call', { name: 'nope' })).error.code, -32602);
      assert.equal((await rpc('bogus/method')).error.code, -32601);
      assert.ok(raw.every(line => JSON.parse(line).jsonrpc === '2.0'), 'stdout carries only JSON-RPC');
    });
  });
});

test('silkbroad mcp get_budget shows daily caps and room from the spend journal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-mcp-budget-'));
  try {
    await withNodes(async n => {
      await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
      await withMcp(n, 4, async ({ rpc }) => {
        const before = (await call(rpc, 'get_budget')).structuredContent;
        assert.equal(before.daily.day, new Date().toISOString().slice(0, 10));
        assert.deepEqual({ ...before.daily, day: undefined }, { day: undefined, daily_cap: 7, seller_daily_cap: 6,
          spent_today: 0, room_today: 7, sellers: [{ seller: n.sellerID, spent_today: 0, room_today: 6 }] });
        assert.equal((await call(rpc, 'buy_inference', { prompt: 'budget' })).isError, false);
        const after = (await call(rpc, 'get_budget')).structuredContent;
        assert.deepEqual(after.session, { spent: 3, purchases: 1 });
        assert.deepEqual([after.daily.spent_today, after.daily.room_today, after.daily.sellers[0].room_today], [3, 4, 3]);
        // A job's cap drops to the seller's room, so a second job at price 3 still fits; then the room is gone.
        assert.equal((await call(rpc, 'buy_inference', { prompt: 'again' })).isError, false);
        const spent = (await call(rpc, 'get_budget')).structuredContent;
        assert.deepEqual([spent.session.spent, spent.daily.room_today, spent.daily.sellers[0].room_today], [6, 1, 0]);
        const refused = await call(rpc, 'buy_inference', { prompt: 'third' });
        assert.equal(refused.isError, true);
        assert.match(refused.content[0].text, /daily spend cap/);
      }, ['--spend-journal', join(dir, 'spend.sqlite'), '--daily-cap', '7', '--seller-daily-cap', '6']);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('silkbroad mcp post_bid publishes a bid signed by the buyer node that the seller sees', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    await withMcp(n, 4, async ({ rpc }) => {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      const posted = await call(rpc, 'post_bid', { requirements: 'Summaries of public news in JSON', max_price: 6 });
      assert.equal(posted.isError, false, posted.content[0].text);
      const seen = await eventually(async () => JSON.parse(await cli('list', '--node', n.sellerOrigin))
        .find(l => l.body.side === 'bid' && l.body.details.requirements === 'Summaries of public news in JSON'), 'seller sees bid', 200);
      assert.equal(seen.publicKey, n.buyerID);
      assert.equal(seen.body.terms.indicativeMax, 6);
      assert.equal((await call(rpc, 'post_bid', { requirements: '', max_price: 1 })).isError, true);
      // #228: list_bids shows public demand, our own bid included and marked.
      const listed = await eventually(async () => (await call(rpc, 'list_bids')).structuredContent.bids
        .find(b => b.requirements === 'Summaries of public news in JSON'), 'mcp sees bid', 200);
      assert.equal(listed.buyer, n.buyerID);
      assert.equal(listed.indicative_max, 6);
      assert.equal(listed.mine, true);
      assert.equal(listed.listing_id, posted.structuredContent.listing_id);
      assert.deepEqual((await call(rpc, 'list_bids', { model: 'nope' })).structuredContent.bids, []);
      assert.equal((await call(rpc, 'list_bids', { model: 3 })).isError, true);
      // The node accepts only bids signed by its own key for its own origin.
      const now = clock();
      const forged = sign('listing', { side: 'bid', service: 'inference/mock-v1', origin: n.buyerOrigin,
        details: { requirements: 'forged' }, terms: { unit: 'simulated-credit/job', indicativeMax: 1 },
        issuedAt: now, expiresAt: now + 60 }, loadKey(n.sellerKey));
      const res = await fetch(n.buyerOrigin + '/local/bids', { method: 'POST', body: encode(forged) });
      assert.equal(res.status, 400);
    });
  });
});

// #232: the same signed reports and trust as `list` and `buy` rank and hide offers over MCP.
test('silkbroad mcp ranks and hides offers by trusted signed reports', async () => {
  await withNodes(async n => {
    const dir = await mkdtemp(join(tmpdir(), 'silkbroad-mcp-report-'));
    try {
      await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
      const file = join(dir, 'report.json');
      await writeFile(file, await cli('report', '--key', n.buyerKey, '--subject-type', 'peer',
        '--subject=' + n.sellerID, '--reason', 'abuse') + '\n');
      const trust = ['--report', file, '--trust-reporter=' + n.buyerID];
      await withMcp(n, 4, async ({ rpc }) => {
        const [offer] = (await call(rpc, 'list_offers')).structuredContent.offers;
        assert.deepEqual([offer.seller, offer.score], [n.sellerID, -2]);
        assert.equal((await call(rpc, 'buy_inference', { prompt: 'still allowed' })).isError, false);
      }, trust);
      await withMcp(n, 4, async ({ rpc }) => {
        assert.deepEqual((await call(rpc, 'list_offers')).structuredContent.offers, []);
        const refused = await call(rpc, 'buy_inference', { prompt: 'hidden' });
        assert.equal(refused.isError, true);
        assert.match(refused.content[0].text, /no live pinned seller/);
      }, [...trust, '--hide-reported']);
      // An untrusted reporter's report changes nothing.
      await withMcp(n, 4, async ({ rpc }) => {
        assert.equal((await call(rpc, 'list_offers')).structuredContent.offers[0].score, 0);
      }, ['--report', file, '--hide-reported']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
