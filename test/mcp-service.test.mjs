// SPDX-License-Identifier: Apache-2.0
// MCP buy_service (#236): agents buy any connector's service, not only inference, with buy_inference's rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { withMcp } from '../support/mcp.mjs';
import { checkReport } from '../src/moderation.mjs';

const wordCount = fileURLToPath(new URL('../examples/connectors/word-count.mjs', import.meta.url));
const call = async (rpc, name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;

test('silkbroad mcp lists and buys a connector service with buy_service', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    await withMcp(n, 4, async ({ rpc }) => {
      const { tools } = (await rpc('tools/list')).result;
      assert.ok(tools.some(t => t.name === 'buy_service'));

      // Default list_offers stays inference-only; service= lists the connector's offers.
      assert.deepEqual((await call(rpc, 'list_offers')).structuredContent.offers, []);
      const listed = (await call(rpc, 'list_offers', { service: 'text/word-count-v1' })).structuredContent.offers;
      assert.deepEqual(listed.map(o => [o.service, o.price, o.seller]), [['text/word-count-v1', 3, n.sellerID]]);
      assert.equal(listed[0].max_prompt_bytes, undefined);

      const bought = await call(rpc, 'buy_service', { service: 'text/word-count-v1', input: { text: 'one two three' } });
      assert.equal(bought.isError, false, bought.content[0].text);
      assert.deepEqual(JSON.parse(bought.structuredContent.output), { words: 3 });
      assert.equal(bought.structuredContent.price, 3);
      assert.equal(bought.structuredContent.listing_id, listed[0].listing_id);
      assert.equal(bought.structuredContent.offer_price, 3);
      assert.equal(bought.structuredContent.service, 'text/word-count-v1');
      const receipt = (await call(rpc, 'get_receipt', { receipt_hash: bought.structuredContent.receipt_hash })).structuredContent;
      assert.equal(receipt.receipt.publicKey, n.sellerID);
      const reported = (await call(rpc, 'report_seller', { receipt_hash: bought.structuredContent.receipt_hash, reason: 'spam' })).structuredContent;
      assert.equal(checkReport(reported.report).subject, n.sellerID);

      const fail = async (args, pattern) => {
        const r = await call(rpc, 'buy_service', args);
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, pattern);
      };
      await fail({ service: 'text/word-count-v1', input: { text: 'x' }, max_price: 2 }, /above the cap 2/);
      await fail({ service: 'text/word-count-v1', input: { text: 'x' }, max_price: 9 }, /server cap 4/);
      await fail({ service: 'text/nope-v1', input: {} }, /no live pinned seller/);
      await fail({ service: 'text/word-count-v1', input: [] }, /JSON object/);
      await fail({ service: 'inference/mock-v1', input: { prompt: 'x' } }, /buy_inference/);
      // The seller's connector refuses bad input: no receipt, nothing charged, not retried.
      await fail({ service: 'text/word-count-v1', input: { words: 'x' } }, /without a verified receipt/);
    }, ['--no-peer-transport']);
  }, { sellerArgs: ['--connector', wordCount] });
});
