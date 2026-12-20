import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cli, ports, start, stopNodes } from '../support/local-demo.mjs';

// Flag checks run before the optional libp2p package loads, so these need no extra dependencies.
test('serve libp2p flags: --no-peer-transport excludes them, --peer-transport-ws takes a port', async () => {
  for (const flags of [['--peer-transport'], ['--peer-transport-buyer', 'x'], ['--gossip-peer', 'x'], ['--gossip-open'], ['--peer-transport-ws', '0']])
    await assert.rejects(cli('serve', '--key', '/nonexistent', '--no-peer-transport', ...flags), /--no-peer-transport cannot go with/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--peer-transport-ws', '70000'), /port 0-65535/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--gossip-open', '--tls-cert', 'x', '--tls-key', 'x'), /omit --tls-cert/);
});

// Without integration/peer-transport installed (root CI), serve falls back to HTTP-only unless libp2p is asked for (#107).
const installed = existsSync(fileURLToPath(new URL('../integration/peer-transport/node_modules/libp2p', import.meta.url)));
test('serve without the peer transport package: HTTP-only by default, error when libp2p is required', { skip: installed && 'package installed' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-no-p2p-')), children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const key = join(dir, 'seller.key');
  await cli('keygen', '--out', key);
  const [plain, required] = await ports(2);
  await start(children, '--bind', plain, '--key', key, '--offer', '3');
  await sleep(300);
  assert.equal(children[0].exitCode, null);
  assert.equal(children[0].output().split('\n').filter(Boolean).length, 1);
  await assert.rejects(cli('serve', '--bind', required, '--key', key, '--offer', '3', '--gossip-open'), /npm ci/);
});

test('buy --subscribe and --pass refuse --session and --grant-out', async () => {
  await assert.rejects(cli('buy', '--node', 'http://127.0.0.1:1', '--key', '/nonexistent', '--cap', '1', '--prompt', 'x',
    '--peer-route', '/ip4/127.0.0.1/tcp/1/p2p/x', '--subscribe', '--pass-out', '/nonexistent', '--session', '--max-steps', '1'),
    /--subscribe and --pass cannot go with --session or --grant-out/);
});

test('--pay flags go together', async () => {
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--offer', '3', '--pay', 'base-sepolia'), /--pay-token, --pay-wallet, --pay-journal/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--pay', 'base-sepolia', '--pay-token', 'x', '--pay-wallet', 'x',
    '--pay-journal', 'x'), /--pay requires --offer/);
  await assert.rejects(cli('buy', '--node', 'http://127.0.0.1:1', '--key', '/nonexistent', '--cap', '1', '--prompt', 'x',
    '--pay', 'base-sepolia'), /--pay-max/);
  await assert.rejects(cli('buy', '--node', 'http://127.0.0.1:1', '--key', '/nonexistent', '--cap', '1', '--prompt', 'x',
    '--pay-mainnet'), /--pay-mainnet needs --pay/);
});

test('serve tunnel flags go together and need pinned libp2p buyers', async () => {
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--tunnel-allow', 'example.com:443'), /--tunnel-price/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--tunnel-price', '1'), /--tunnel-allow HOST:PORT\.\.\. or a tunnel connector/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--tunnel-per', 'unit:kib'), /--tunnel-price/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--tunnel-allow', 'example.com:443', '--tunnel-price', '1',
    '--connector-cmd', 'x'), /--tunnel-allow or a tunnel connector, not both/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--tunnel-allow', 'example.com:443', '--tunnel-price', '1'), /--peer-transport-buyer/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--peer-transport', '--peer-transport-buyer', 'x', '--tunnel-allow', 'example.com:443',
    '--tunnel-price', '1', '--tunnel-per', 'unit:gb'), /--tunnel-per/);
  await assert.rejects(cli('tunnel', '--node', 'http://127.0.0.1:1', '--key', '/nonexistent', '--cap', '1', '--peer-route', '/ip4/127.0.0.1/tcp/1'),
    /exactly one --peer/);
});

test('metered payment flags: --pay-deposit for buyers, never with --pay-max; paid tunnels need it (#106)', async () => {
  await assert.rejects(cli('buy', '--node', 'http://127.0.0.1:1', '--key', '/nonexistent', '--cap', '1', '--prompt', 'x',
    '--pay', 'base-sepolia', '--pay-token', 'x', '--pay-wallet', 'x', '--pay-max', '1', '--pay-deposit', '5'), /--pay-deposit for metered/);
  await assert.rejects(cli('tunnel', '--node', 'http://127.0.0.1:1', '--key', '/nonexistent', '--cap', '1', '--peer-route', '/ip4/127.0.0.1/tcp/1',
    '--pay', 'base-sepolia', '--pay-token', 'x', '--pay-wallet', 'x'), /--pay-deposit/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--offer', '3', '--pay-deposit-max', '5000'), /--pay-deposit-max needs --pay/);
  // Review escrow (#48): fixed-price paid offers only, with at least one reviewer.
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--offer', '3', '--escrow', '0x1', '--escrow-reviewer', '0x2'), /--escrow needs --pay/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--offer', '3', '--pay', 'base-sepolia', '--pay-token', 'x', '--pay-wallet', 'x',
    '--pay-journal', 'x', '--escrow', '0x1'), /--escrow-reviewer/);
  await assert.rejects(cli('serve', '--key', '/nonexistent', '--offer', '3', '--escrow-max-seconds', '900'), /needs --escrow/);
});
