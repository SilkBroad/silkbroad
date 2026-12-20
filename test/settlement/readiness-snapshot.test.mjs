import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../src/protocol.mjs';

const address = '0x' + 'a'.repeat(40), channelId = 'b'.repeat(64);
const blockHash = '0x' + 'c'.repeat(64);
const script = fileURLToPath(new URL('../../scripts/anvil-snapshot.mjs', import.meta.url));
const word = n => BigInt(n).toString(16).padStart(64, '0');
const input = {
  contract: address, channelId, runtimeSha256: sha256(Buffer.from('6000', 'hex')),
  config: { payer: address, payerAuthorizer: address, receiver: address,
    receiverAuthorizer: address, token: address, withdrawDelay: 3600, salt: '0'.repeat(64) },
};
function snapshot(data) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      stdio: 'pipe', timeout: 8000, env: { PATH: process.env.PATH },
    });
    let stdout = '', stderr = '';
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr += b; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(data));
  });
}

test('snapshot CLI uses read-only loopback RPC and rejects unknown networks, clients and state', async () => {
  let mode = 'valid';
  const seen = [];
  const allowed = new Set(['eth_chainId', 'web3_clientVersion', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const bytes of req) text += bytes;
    const { id, method, params } = JSON.parse(text);
    seen.push(method);
    let result;
    if (!allowed.has(method)) { res.writeHead(500).end(); return; }
    if (method === 'eth_chainId') result = mode === 'production-chain' ? '0x2105' : '0x7a69';
    if (method === 'web3_clientVersion') result = mode === 'unknown-client' ? 'geth/fixture' : 'anvil/fixture';
    if (method === 'eth_getBlockByNumber') result = {
      hash: mode === 'reorg' && params[0] !== 'latest' ? '0x' + 'd'.repeat(64) : blockHash,
      number: '0x1', timestamp: '0x3e8',
    };
    if (method === 'eth_getCode' || method === 'eth_call') {
      assert.deepEqual(params.at(-1), { blockHash, requireCanonical: true });
    }
    if (method === 'eth_getCode') result = mode === 'wrong-code' ? '0x6001' : '0x6000';
    if (method === 'eth_call') {
      const selector = params[0].data.slice(0, 10);
      if (selector === '0x5e5e0b87') result = '0x' + channelId;
      if (selector === '0x7a7ebd7b') result = '0x' + word(10000) + word(0);
      if (selector === '0xb7f06ebe') result = '0x' + word(mode === 'inconsistent-withdrawal' ? 0 : 7000) + word(999);
      assert.ok(result, 'unexpected contract call');
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const valid = await snapshot({ ...input, origin, time: 1 });
    assert.equal(valid.code, 0, valid.stderr);
    assert.ok(JSON.parse(valid.stdout).sampledAt > 1000, 'caller cannot inject the sampling clock');
    for (const [scenario, reason] of [
      ['production-chain', /local chain ID/], ['unknown-client', /requires Anvil/],
      ['wrong-code', /pinned runtime/], ['reorg', /no longer canonical/],
      ['inconsistent-withdrawal', /inconsistent withdrawal/],
    ]) {
      mode = scenario;
      const result = await snapshot({ ...input, origin });
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, reason);
    }
    assert.ok(seen.length > 0);
    assert.ok(seen.every(method => allowed.has(method)), 'snapshot must never sign or submit');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
