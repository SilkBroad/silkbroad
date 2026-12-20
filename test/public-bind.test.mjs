import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { exchange, CATALOG } from '../src/transport.mjs';
import { verify, peerOrigin } from '../src/protocol.mjs';

const run = promisify(execFile);
const lan = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address;

test('peer origins: HTTPS may leave loopback, plain HTTP may not', () => {
  for (const ok of ['http://127.0.0.1:80', 'https://127.0.0.1:443', 'https://203.0.113.7:8443', 'https://seller.example.com:443'])
    assert.equal(peerOrigin(ok), ok);
  for (const bad of ['http://203.0.113.7:80', 'http://seller.example.com:80', 'https://seller.example.com',
    'https://Seller.example.com:443', 'https://256.1.1.1:443', 'https://1.2.3.4:0', 'https://a.b:443/path', 'https://-a.b:443'])
    assert.throws(() => peerOrigin(bad));
});

test('a seller bound beyond loopback trades over pinned TLS at its public URL; /local stays loopback-only',
  { skip: lan ? false : 'no non-loopback IPv4 interface' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-public-'));
  const children = [];
  try {
    const [sellerBind, buyerBind] = await ports(2);
    const port = sellerBind.split(':')[1], publicUrl = `https://${lan}:${port}`;
    const cert = join(dir, 'seller.pem'), tlsKey = join(dir, 'seller.key');
    await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1', '-subj', '/CN=SilkBroad public bind test',
      '-addext', 'subjectAltName=IP:' + lan, '-keyout', tlsKey, '-out', cert]);
    const sellerKey = join(dir, 'seller-id'), buyerKey = join(dir, 'buyer-id');
    const [seller, buyer] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
    const buyerOrigin = 'http://' + buyerBind;
    await assert.rejects(start(children, '--bind', '0.0.0.0:' + port, '--key', sellerKey, '--offer', '3'), /requires TLS and a public URL/);
    const status = await start(children, '--bind', '0.0.0.0:' + port, '--key', sellerKey, '--offer', '3',
      '--tls-cert', cert, '--tls-key', tlsKey, '--public-url', publicUrl, '--peer', buyer + '@' + buyerOrigin);
    assert.equal(status.origin, publicUrl);
    const sellerPeer = seller + '@' + publicUrl, pin = '--peer-cert=' + seller + '=' + cert;
    await start(children, '--bind', buyerBind, '--key', buyerKey, '--peer=' + sellerPeer, pin);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length, 'buyer sees public seller');
    const frames = (await cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--cap', '4', '--prompt', 'over the LAN',
      '--peer=' + sellerPeer, pin)).split('\n').map(JSON.parse);
    assert.equal(verify(frames.pop(), 'receipt', seller).simulatedCharged, 3);
    assert.equal(frames.map(f => verify(f, 'chunk', seller).text).join(''), 'mock: over the LAN');
    const remote = await exchange(publicUrl, CATALOG, { certificate: await readFile(cert) });
    assert.equal(remote.statusCode, 404); remote.resume();
  } finally {
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
  }
});
