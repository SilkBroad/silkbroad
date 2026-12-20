// SPDX-License-Identifier: Apache-2.0
// #191: MCP never lists or buys a subscription offer by accident; with --pass, buy_inference sends free pass jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { withMcp } from '../support/mcp.mjs';

const call = async (rpc, name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const init = rpc => rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });

test('mcp skips subscription offers without a pass and uses a saved pass for free jobs', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    // No pass: the subscription offer is neither listed nor bought.
    await withMcp(n, 10, async ({ rpc }) => {
      await init(rpc);
      assert.deepEqual((await call(rpc, 'list_offers')).structuredContent.offers, []);
      const refused = await call(rpc, 'buy_inference', { prompt: 'no pass' });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /--pass/);
    }, ['--no-peer-transport']);
    const passFile = join(n.buyerKey, '..', 'pass.json');
    await cli('buy', '--node', n.buyerOrigin, '--key', n.buyerKey, '--peer=' + n.sellerPeer, '--cap', '5',
      '--prompt', 'subscribe', '--subscribe', '--pass-out', passFile, '--no-peer-transport');
    const pass = JSON.parse(await readFile(passFile, 'utf8'));
    // With the pass: free jobs even with a zero server cap; the seller's fair-use cap (--pass-jobs 2) is a tool error.
    await withMcp(n, 0, async ({ rpc }) => {
      await init(rpc);
      const [offer] = (await call(rpc, 'list_offers')).structuredContent.offers;
      assert.equal(offer.seller, n.sellerID);
      assert.equal(offer.per, 'period');
      assert.equal(offer.pass_expires_at, pass.body.expiresAt);
      for (const prompt of ['first', 'second']) {
        const bought = await call(rpc, 'buy_inference', { prompt });
        assert.equal(bought.isError, false, bought.content[0].text);
        assert.equal(bought.structuredContent.output, 'mock: ' + prompt);
        assert.equal(bought.structuredContent.price, 0);
        assert.equal(bought.structuredContent.pass_expires_at, pass.body.expiresAt);
      }
      const exhausted = await call(rpc, 'buy_inference', { prompt: 'one too many' });
      assert.equal(exhausted.isError, true);
      assert.match(exhausted.content[0].text, /^pass_refused: /);
    }, ['--pass', passFile, '--no-peer-transport']);
  }, { sellerArgs: ['--per', 'period', '--period', '300', '--pass-jobs', '2'] });
});
