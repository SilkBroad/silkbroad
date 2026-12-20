import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readAnvilChannel } from '../src/settlement/anvil.mjs';
import { sha256 } from '../src/protocol.mjs';

const addr = '0x' + 'a'.repeat(40), hash = '0x' + 'a'.repeat(64), channelId = 'b'.repeat(64);
const word = n => n.toString(16).padStart(64, '0');

async function withRPC(handler, action) {
  const server = createServer(async (req, res) => {
    try {
      let input = '';
      for await (const bytes of req) input += bytes;
      const { id, method, params } = JSON.parse(input);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: handler(method, params) }));
    } catch { res.statusCode = 500; res.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await action('http://127.0.0.1:' + server.address().port); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
function fake({ chain = '0x7a69', drift = false } = {}) {
  return (method, params) => {
    if (method === 'eth_chainId') return chain;
    if (method === 'web3_clientVersion') return 'anvil/unit-test';
    if (method === 'eth_getBlockByNumber') {
      return { hash: drift && params[0] !== 'latest' ? '0x' + 'c'.repeat(64) : hash,
        number: '0x1', timestamp: '0x3e8' };
    }
    const tag = method === 'eth_call' ? params[1] : params.at(-1);
    assert.deepEqual(tag, { blockHash: hash, requireCanonical: true });
    if (method === 'eth_getCode') return '0x6000';
    assert.equal(method, 'eth_call');
    const selector = params[0].data.slice(0, 10);
    if (selector === '0x5e5e0b87') return '0x' + channelId;
    if (selector === '0x7a7ebd7b') return '0x' + word(10000) + word(3000);
    if (selector === '0xb7f06ebe') return '0x' + word(7000) + word(999);
    throw new Error('unexpected selector');
  };
}
const input = {
  contract: addr, channelId, runtimeSha256: sha256(Buffer.from('6000', 'hex')), time: () => 5000,
  config: { payer: addr, payerAuthorizer: addr, receiver: addr, receiverAuthorizer: addr,
    token: addr, withdrawDelay: 3600, salt: '0'.repeat(64) },
};

test('Anvil snapshots pin every contract read to one block and reject untrusted observations', async () => {
  await withRPC(fake(), async origin => {
    assert.deepEqual(await readAnvilChannel({ ...input, origin }), {
      channelId, balance: '10000', totalClaimed: '3000', sampledAt: 5000, chainTime: 1000,
      withdrawInitiatedAt: 999, withdrawDelay: 3600,
    });
    await assert.rejects(readAnvilChannel({ ...input, origin, runtimeSha256: '1'.repeat(64) }), /pinned runtime/);
    await assert.rejects(readAnvilChannel({ ...input, origin, channelId: '1'.repeat(64) }), /configuration does not match/);
  });
  await withRPC(fake({ chain: '0x1' }), async origin => {
    await assert.rejects(readAnvilChannel({ ...input, origin }), /local chain ID/);
  });
  await withRPC(fake({ drift: true }), async origin => {
    await assert.rejects(readAnvilChannel({ ...input, origin }), /no longer canonical/);
  });
  await assert.rejects(readAnvilChannel({ ...input, origin: 'https://example.com' }), /127\.0\.0\.1/);
});
