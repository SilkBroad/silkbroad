import { clock, digest, insist, integer, keys, sha256 } from '../protocol.mjs';
import { exchange, readBytes } from '../transport.mjs';

// Lab-only. Exposes only a fixed set of read methods on loopback Anvil.
const ID = 1;
const MAX_RPC_BODY = 128 * 1024;
const word = hex => hex.padStart(64, '0');
const quantity = (value) => {
  insist(typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value), 'invalid RPC quantity');
  return BigInt(value);
};
function address(value) {
  insist(typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value), 'expected lowercase address');
  return value;
}
function data(value, words) {
  insist(typeof value === 'string' && /^0x[0-9a-f]*$/.test(value) && value.length === 2 + 64 * words,
    'unexpected ABI result');
  return value.slice(2).match(/.{64}/g);
}

async function rpc(origin, method, params = []) {
  const response = await exchange(origin, '/', {
    method: 'POST', payload: { jsonrpc: '2.0', id: ID, method, params }, timeout: 4500,
  });
  try {
    insist(response.statusCode === 200, 'unexpected local RPC status');
    const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(response, MAX_RPC_BODY)));
    insist(row?.jsonrpc === '2.0' && row.id === ID && Object.hasOwn(row, 'result') && !Object.hasOwn(row, 'error'),
      'local RPC rejected ' + method);
    return row.result;
  } finally { response.destroy(); }
}

export async function readAnvilChannel({ origin, contract, runtimeSha256, channelId, config, time = clock }) {
  address(contract);
  digest(runtimeSha256, 'pinned runtime SHA-256');
  digest(channelId, 'pinned channel ID');
  keys(config, 'payer', 'payerAuthorizer', 'receiver', 'receiverAuthorizer', 'token', 'withdrawDelay', 'salt');
  const addresses = ['payer', 'payerAuthorizer', 'receiver', 'receiverAuthorizer', 'token'];
  const packed = addresses.map(k => word(address(config[k]).slice(2))).join('');
  digest(config.salt, 'channel salt');
  integer(config.withdrawDelay, 1, 2_592_000, 'withdraw delay');
  const channelTuple = packed + word(config.withdrawDelay.toString(16)) + config.salt;

  const sampledAt = time();
  const chain = await rpc(origin, 'eth_chainId');
  insist(quantity(chain) === 31337n, 'prototype requires local chain ID 31337');
  const version = await rpc(origin, 'web3_clientVersion');
  insist(typeof version === 'string' && /^anvil\//i.test(version), 'prototype requires Anvil');
  const tip = await rpc(origin, 'eth_getBlockByNumber', ['latest', false]);
  insist(typeof tip?.hash === 'string' && /^0x[0-9a-f]{64}$/.test(tip.hash), 'missing block hash');
  quantity(tip.number);
  const block = { blockHash: tip.hash, requireCanonical: true };

  const code = await rpc(origin, 'eth_getCode', [contract, block]);
  insist(typeof code === 'string' && /^0x(?:[0-9a-f]{2})+$/.test(code) &&
    sha256(Buffer.from(code.slice(2), 'hex')) === runtimeSha256, 'contract code does not match pinned runtime');
  const call = (selector, arg) => rpc(origin, 'eth_call', [{ to: contract, data: selector + arg }, block]);
  const [calculated] = data(await call('0x5e5e0b87', channelTuple), 1);
  insist(calculated === channelId, 'configuration does not match pinned channel');
  const [[balance, totalClaimed], [pending, initiated]] = await Promise.all([
    call('0x7a7ebd7b', channelId).then(value => data(value, 2)),
    call('0xb7f06ebe', channelId).then(value => data(value, 2)),
  ]);
  const asBig = v => BigInt('0x' + v);
  for (const w of [balance, totalClaimed, pending]) insist(asBig(w) < 1n << 128n, 'invalid uint128 state');
  insist(asBig(initiated) < 1n << 40n, 'invalid withdrawal timestamp');
  const ts = quantity(tip.timestamp);
  insist(ts > 0n && ts < (1n << 40n), 'invalid chain timestamp');
  insist(asBig(initiated) <= ts && (asBig(initiated) === 0n) === (asBig(pending) === 0n), 'inconsistent withdrawal state');
  const stillCanonical = await rpc(origin, 'eth_getBlockByNumber', [tip.number, false]);
  insist(stillCanonical?.hash === tip.hash, 'snapshot block is no longer canonical');
  return {
    channelId,
    balance: asBig(balance).toString(), totalClaimed: asBig(totalClaimed).toString(),
    sampledAt, chainTime: Number(ts), withdrawInitiatedAt: Number(asBig(initiated)), withdrawDelay: config.withdrawDelay,
  };
}
