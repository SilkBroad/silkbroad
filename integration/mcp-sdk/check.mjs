// The official MCP TypeScript SDK client, over stdio, buys from a local mock seller via `silkbroad mcp`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cli, eventually, withNodes } from '../../support/local-demo.mjs';
import { mcpCommand } from '../../support/mcp.mjs';

test('MCP SDK client lists SilkBroad tools and completes buy_inference over stdio', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const client = new Client({ name: 'silkbroad-sdk-check', version: '0.1.0' });
    await client.connect(new StdioClientTransport({ ...mcpCommand(n, 4), stderr: 'inherit' }));
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(t => t.name).sort(), ['buy_inference', 'buy_service', 'get_budget', 'get_receipt', 'list_bids', 'list_offers', 'post_bid', 'report_seller', 'search_market', 'search_x402']);
      const offers = await client.callTool({ name: 'list_offers', arguments: {} });
      assert.equal(offers.structuredContent.offers[0].model, 'mock-echo');
      const bought = await client.callTool({ name: 'buy_inference', arguments: { prompt: 'Hello from MCP' } });
      assert.equal(bought.isError, false);
      assert.equal(bought.structuredContent.output, 'mock: Hello from MCP');
      const receipt = await client.callTool({ name: 'get_receipt',
        arguments: { receipt_hash: bought.structuredContent.receipt_hash } });
      assert.equal(receipt.structuredContent.receipt.publicKey, n.sellerID);
    } finally { await client.close(); }
  });
});
