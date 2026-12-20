// A buyer and a seller in two separate Linux network namespaces, joined only by a veth pair.
// The buyer reaches the seller at its non-loopback public URL over pinned TLS. Needs root and `ip`
// (CI runs it with sudo); skipped elsewhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cli, cliIn, eventually, startIn, stopNodes } from '../support/local-demo.mjs';
import { verify } from '../src/protocol.mjs';

const run = promisify(execFile);
const ip = (...args) => run('ip', args);
const skip = await (async () => {
  if (process.getuid?.() !== 0) return 'needs root for network namespaces';
  try { await ip('netns', 'list'); return false; } catch { return 'iproute2 `ip netns` unavailable'; }
})();

test('buyer and seller in separate network namespaces trade over the non-loopback link', { skip }, async () => {
  const tag = process.pid.toString(36);
  const [sellerNs, buyerNs] = ['sbs' + tag, 'sbb' + tag];
  const [sellerIf, buyerIf] = ['sbvs' + tag, 'sbvb' + tag];
  const sellerIp = '10.231.0.1', buyerIp = '10.231.0.2';
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-netns-'));
  const children = [];
  try {
    await ip('netns', 'add', sellerNs);
    await ip('netns', 'add', buyerNs);
    await ip('link', 'add', sellerIf, 'netns', sellerNs, 'type', 'veth', 'peer', 'name', buyerIf, 'netns', buyerNs);
    for (const [ns, dev, addr] of [[sellerNs, sellerIf, sellerIp], [buyerNs, buyerIf, buyerIp]]) {
      await ip('-n', ns, 'addr', 'add', addr + '/30', 'dev', dev);
      await ip('-n', ns, 'link', 'set', dev, 'up');
      await ip('-n', ns, 'link', 'set', 'lo', 'up');
    }
    const inSeller = ['ip', 'netns', 'exec', sellerNs], inBuyer = ['ip', 'netns', 'exec', buyerNs];

    const cert = join(dir, 'seller.pem'), tlsKey = join(dir, 'seller.tls');
    await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1', '-subj', '/CN=SilkBroad netns test',
      '-addext', 'subjectAltName=IP:' + sellerIp, '-keyout', tlsKey, '-out', cert]);
    const sellerKey = join(dir, 'seller-id'), buyerKey = join(dir, 'buyer-id');
    const [seller, buyer] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
    const publicUrl = `https://${sellerIp}:8443`, buyerOrigin = 'http://127.0.0.1:8080';

    // The seller only knows the buyer's identity; the buyer's loopback origin is unreachable from the seller's namespace.
    await startIn(children, inSeller, '--bind', '0.0.0.0:8443', '--key', sellerKey, '--offer', '3',
      '--tls-cert', cert, '--tls-key', tlsKey, '--public-url', publicUrl, '--peer', buyer + '@' + buyerOrigin);
    const sellerPeer = seller + '@' + publicUrl, pin = '--peer-cert=' + seller + '=' + cert;
    await startIn(children, inBuyer, '--bind', '127.0.0.1:8080', '--key', buyerKey, '--peer=' + sellerPeer, pin);

    // Same loopback port in the buyer's namespace has no seller behind it: the namespaces really are apart.
    await assert.rejects(cliIn(inBuyer, 'list', '--node', 'http://127.0.0.1:8443'));

    await eventually(async () => JSON.parse(await cliIn(inBuyer, 'list', '--node', buyerOrigin)).length,
      'buyer sees seller across namespaces', 120);
    const frames = (await cliIn(inBuyer, 'buy', '--node', buyerOrigin, '--key', buyerKey, '--cap', '4',
      '--prompt', 'across namespaces', '--peer=' + sellerPeer, pin)).split('\n').map(JSON.parse);
    assert.equal(verify(frames.pop(), 'receipt', seller).simulatedCharged, 3);
    assert.equal(frames.map(f => verify(f, 'chunk', seller).text).join(''), 'mock: across namespaces');
  } finally {
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
    for (const ns of [sellerNs, buyerNs]) await ip('netns', 'del', ns).catch(() => {});
  }
});
