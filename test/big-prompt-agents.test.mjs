// SPDX-License-Identifier: Apache-2.0
// Big prompts through the MCP server (#63): each offer states its own
// prompt limit, and only offers whose limit fits the prompt are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { withMcp } from '../support/mcp.mjs';

const ready = n => eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
const call = async (rpc, name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const big = 'é'.repeat(51200); // 100 KB of UTF-8

test('MCP buys a 100 KB prompt from an offer that takes it, and refuses a larger one', async () => {
  await withNodes(async n => {
    await ready(n);
    await withMcp(n, 4, async ({ rpc }) => {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      const listed = await call(rpc, 'list_offers');
      assert.equal(listed.structuredContent.offers[0].max_prompt_bytes, 102400);
      const bought = await call(rpc, 'buy_inference', { prompt: big });
      assert.equal(bought.isError, false, bought.content[0].text);
      assert.equal(bought.structuredContent.output, 'mock: 102400 bytes: ' + 'é'.repeat(32));
      const tooBig = await call(rpc, 'buy_inference', { prompt: 'x'.repeat(102401) });
      assert.equal(tooBig.isError, true);
      assert.match(tooBig.content[0].text, /largest live offer takes 102400/);
    });
  }, { sellerArgs: ['--max-prompt-bytes', '102400'] });
});

test('an offer without a stated limit keeps 512 bytes in MCP', async () => {
  await withNodes(async n => {
    await ready(n);
    await withMcp(n, 4, async ({ rpc }) => {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      assert.equal((await call(rpc, 'list_offers')).structuredContent.offers[0].max_prompt_bytes, 512);
      const tooBig = await call(rpc, 'buy_inference', { prompt: 'x'.repeat(513) });
      assert.match(tooBig.content[0].text, /largest live offer takes 512/);
    });
  });
});
