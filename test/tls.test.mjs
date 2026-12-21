import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer as createSecureServer } from 'node:https';
import { once } from 'node:events';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { promisify } from 'node:util';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { exchange, LISTINGS } from '../src/transport.mjs';
import { verify } from '../src/protocol.mjs';

const run = promisify(execFile);
async function certificate(dir, name, san = 'IP:127.0.0.1') {
  const cert = join(dir, name + '.pem'), key = join(dir, name + '.key');
  // Throw if unavailable: this is a required integration test, not a conditional skip.
  await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
    '-subj', '/CN=SilkBroad isolated test', '-addext', 'subjectAltName=' + san, '-keyout', key, '-out', cert]);
  return { key, cert };
}

test('independent CLI peers trade over pinned TLS 1.3 and refuse wrong keys, wrong pins and HTTP downgrade', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-tls-'));
  const children = [];
  try {
    const [sellerBind, buyerBind] = await ports(2);
    const [sellerTLS, buyerTLS] = await Promise.all([certificate(dir, 'seller-transport'), certificate(dir, 'buyer-transport')]);
    const sellerKey = join(dir, 'seller-id'), buyerKey = join(dir, 'buyer-id'), wrongKey = join(dir, 'wrong-id');
    const [seller, buyer, wrong] = await Promise.all([sellerKey, buyerKey, wrongKey].map(path => cli('keygen', '--out', path)));
    const sellerOrigin = 'https://' + sellerBind, buyerOrigin = 'https://' + buyerBind;
    const sellerPeer = seller + '@' + sellerOrigin, buyerPeer = buyer + '@' + buyerOrigin;
    const pin = (id, path) => '--peer-cert=' + id + '=' + path;
    await Promise.all([
      start(children, '--bind', sellerBind, '--key', sellerKey, '--tls-cert', sellerTLS.cert, '--tls-key', sellerTLS.key,
        '--offer', '3', '--peer=' + buyerPeer, pin(buyer, buyerTLS.cert)),
      start(children, '--bind', buyerBind, '--key', buyerKey, '--tls-cert', buyerTLS.cert, '--tls-key', buyerTLS.key,
        '--bid', 'Synthetic request', '--bid-max', '4', '--peer=' + sellerPeer, pin(seller, sellerTLS.cert)),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin, '--node-cert', buyerTLS.cert)).length,
      'buyer sees authenticated seller');
    await eventually(async () => JSON.parse(await cli('list', '--node', sellerOrigin, '--node-cert', sellerTLS.cert)).length,
      'seller sees authenticated bid');
    // No node of your own: list and buy read the pinned seller's signed /v1/listings.
    const direct = JSON.parse(await cli('list', '--peer=' + sellerPeer, pin(seller, sellerTLS.cert)));
    assert.ok(direct.length > 0 && direct.every(l => l.publicKey === seller && l.body.side === 'offer'));
    await assert.rejects(cli('list', '--peer=' + sellerPeer), /requires a certificate pin/);
    const noNode = (await cli('buy', '--key', buyerKey, '--cap', '4', '--prompt', 'no node', '--peer=' + sellerPeer,
      pin(seller, sellerTLS.cert))).split('\n').map(JSON.parse);
    assert.equal(verify(noNode.pop(), 'receipt', seller).simulatedCharged, 3);
    const trade = ['buy', '--node', buyerOrigin, '--node-cert', buyerTLS.cert,
      '--key', buyerKey, '--cap', '4', '--prompt', 'local encryption test'];
    const frames = (await cli(...trade, '--peer=' + sellerPeer, pin(seller, sellerTLS.cert))).split('\n').map(JSON.parse);
    assert.equal(verify(frames.pop(), 'receipt', seller).simulatedCharged, 3);
    assert.equal(frames.map(f => verify(f, 'chunk', seller).text).join(''), 'mock: local encryption test');
    await assert.rejects(cli(...trade, '--peer=' + sellerPeer), /requires a certificate pin/);
    await assert.rejects(cli(...trade, '--peer=' + sellerPeer, pin(seller, buyerTLS.cert)), /certificate/i);
    await assert.rejects(cli(...trade, '--peer', wrong + '@' + sellerOrigin, pin(wrong, sellerTLS.cert)), /no live, trusted/);
    await assert.rejects(cli(...trade, '--peer=' + sellerPeer.replace('https:', 'http:')), /no live, trusted/);
    await assert.rejects(cli('list', '--node', 'http://' + sellerBind));
    const low = connect({
      host: '127.0.0.1', port: Number(sellerBind.split(':')[1]), maxVersion: 'TLSv1.2',
      ca: await readFile(sellerTLS.cert),
    });
    await assert.rejects(once(low, 'secureConnect'), /protocol|version/i);
    low.destroy();
  } finally {
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
  }
});

test('an exact pinned leaf still requires a valid loopback subject identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-tls-san-'));
  try {
    const file = await certificate(dir, 'bad-san', 'DNS:localhost');
    const cert = await readFile(file.cert);
    let requests = 0;
    const server = createSecureServer({ cert, key: await readFile(file.key) }, (_req, res) => { requests++; res.end(); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      await assert.rejects(exchange('https://127.0.0.1:' + server.address().port, LISTINGS, { certificate: cert }),
        /IP: 127\.0\.0\.1|cert's altnames/i);
      assert.equal(requests, 0);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
