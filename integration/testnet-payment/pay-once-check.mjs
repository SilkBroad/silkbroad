// pay-once.mjs (#307): capped ETH->USDC swap, then one paid x402 call. Fakes stand in for the chain and the endpoint.
import assert from 'node:assert/strict';
import test from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseEther } from 'viem';
import { BASE_USDC, BASE_WETH, MAX_SWAP_WEI, SWAP_ROUTER, payOnce, swapEthToUsdc } from './pay-once.mjs';

const account = privateKeyToAccount(generatePrivateKey());
const payTo = '0x1111111111111111111111111111111111111111';

function chain({ quoted = 150_000n, usdc = 150_000n, status = 'success' } = {}) {
  const calls = [];
  return {
    calls,
    pub: {
      async simulateContract(c) { calls.push(['quote', c]); return { result: [quoted, 0n, 0, 0n] }; },
      async waitForTransactionReceipt({ hash }) { calls.push(['wait', hash]); return { status }; },
      async readContract(c) { calls.push(['balance', c]); return usdc; },
    },
    wallet: { async writeContract(c) { calls.push(['swap', c]); return '0xabc'; } },
  };
}

function endpoint(atoms = '2000') {
  const seen = [];
  const required = { x402Version: 2, resource: { url: 'https://example.test/x402/e' }, accepts: [{ scheme: 'exact', network: 'eip155:8453',
    amount: atoms, asset: BASE_USDC, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
  const fetch = async (url, init) => {
    seen.push(init.headers);
    if (!init.headers['payment-signature']) return new Response('{}', { status: 402,
      headers: { 'payment-required': Buffer.from(JSON.stringify(required)).toString('base64') } });
    return new Response(JSON.stringify({ service: 'e', output: [1] }), { status: 200 });
  };
  return { fetch, seen };
}

test('swap is capped and keeps 97% of the quote as minimum out', async () => {
  const c = chain();
  await assert.rejects(swapEthToUsdc({ ...c, account, wei: MAX_SWAP_WEI + 1n }), /at most 0.0001 ETH/);
  await assert.rejects(swapEthToUsdc({ ...c, account, wei: 0n }), /more than 0/);
  const out = await swapEthToUsdc({ ...c, account, wei: parseEther('0.00002') });
  assert.equal(out.minOut, 145_500n);
  const [, call] = c.calls.find(([k]) => k === 'swap');
  assert.equal(call.address, SWAP_ROUTER);
  assert.equal(call.value, parseEther('0.00002'));
  assert.deepEqual({ ...call.args[0] }, { tokenIn: BASE_WETH, tokenOut: BASE_USDC, fee: 500, recipient: account.address,
    amountIn: parseEther('0.00002'), amountOutMinimum: 145_500n, sqrtPriceLimitX96: 0n });
});

test('a reverted swap stops before any payment', async () => {
  const c = chain({ status: 'reverted' });
  const e = endpoint();
  await assert.rejects(payOnce({ ...c, account, url: 'https://example.test/x402/e', swapWei: parseEther('0.00001'), fetch: e.fetch, log() {} }), /reverted/);
  assert.equal(e.seen.length, 0);
});

test('swaps, then pays the endpoint once in Base USDC within the cap', async () => {
  const c = chain();
  const e = endpoint();
  const result = await payOnce({ ...c, account, url: 'https://example.test/x402/e', body: { text: 'hi' }, swapWei: parseEther('0.00001'), fetch: e.fetch, log() {} });
  assert.equal(result.status, 200);
  assert.deepEqual(result.paid, { atoms: 2000, payTo, network: 'eip155:8453', asset: BASE_USDC });
  assert.equal(e.seen.length, 2);
  assert.deepEqual(c.calls.map(([k]) => k), ['quote', 'swap', 'wait', 'balance']);
});

test('refuses a price over the cap and caps above $0.01', async () => {
  const c = chain();
  await assert.rejects(payOnce({ ...c, account, url: 'https://example.test/x402/e', maxAtoms: 20_000, fetch: endpoint().fetch, log() {} }), /payment cap/);
  await assert.rejects(payOnce({ ...c, account, url: 'https://example.test/x402/e', maxAtoms: 2000, fetch: endpoint('5000').fetch, log() {} }), /no payment we accept/);
  await assert.rejects(payOnce({ ...chain({ usdc: 0n }), account, url: 'https://example.test/x402/e', fetch: endpoint().fetch, log() {} }), /no USDC/);
});
