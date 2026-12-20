// `silkbroad wallet --out FILE`: a new Base key file for --pay-wallet (mode 0600, never overwritten).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';

const cli = new URL('../../src/cli.mjs', import.meta.url).pathname;

test('wallet writes a private key file and prints only its address', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'sb-wallet-')), 'buyer.evmkey');
  const printed = execFileSync(process.execPath, [cli, 'wallet', '--out', out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const key = readFileSync(out, 'utf8').trim();
  assert.match(key, /^0x[0-9a-f]{64}$/);
  assert.equal(printed, privateKeyToAccount(key).address);
  assert.ok(!printed.includes(key.slice(2)));
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const again = spawnSync(process.execPath, [cli, 'wallet', '--out', out], { encoding: 'utf8' });
  assert.notEqual(again.status, 0);
  assert.equal(readFileSync(out, 'utf8').trim(), key);
});
