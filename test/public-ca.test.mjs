import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { verify } from '../src/protocol.mjs';
import { exchange, LISTINGS } from '../src/transport.mjs';

const run = promisify(execFile);

// A seller on loopback HTTP behind a TLS-terminating proxy (like a tunnel) whose certificate chains to a CA the buyer
// trusts system-wide; the buyer uses --peer-cert KEY=public instead of pinning the rotating proxy certificate.
test('a seller behind a TLS-terminating proxy trades with a buyer that trusts system CAs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-public-ca-'));
  const children = [];
  let proxy;
  const extraCA = process.env.NODE_EXTRA_CA_CERTS;
  try {
    const f = name => join(dir, name);
    await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
      '-subj', '/CN=SilkBroad test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign',
      '-keyout', f('ca.key'), '-out', f('ca.pem')]);
    await run('openssl', ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=localhost',
      '-keyout', f('leaf.key'), '-out', f('leaf.csr')]);
    await writeFile(f('leaf.ext'), 'subjectAltName=DNS:localhost\n');
    await run('openssl', ['x509', '-req', '-in', f('leaf.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial',
      '-days', '1', '-extfile', f('leaf.ext'), '-out', f('leaf.pem')]);

    const [sellerBind, buyerBind, proxyBind] = await ports(3);
    const proxyPort = Number(proxyBind.split(':')[1]), publicUrl = 'https://localhost:' + proxyPort;
    proxy = createServer({ key: await readFile(f('leaf.key')), cert: await readFile(f('leaf.pem')) }, (req, res) => {
      const upstream = request({ host: '127.0.0.1', port: Number(sellerBind.split(':')[1]), path: req.url, method: req.method,
        headers: req.headers }, reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    });
    proxy.listen(proxyPort, '127.0.0.1');
    await once(proxy, 'listening');

    const [seller, buyer] = await Promise.all([cli('keygen', '--out', f('seller-id')), cli('keygen', '--out', f('buyer-id'))]);
    const status = await start(children, '--bind', sellerBind, '--key', f('seller-id'), '--offer', '3', '--public-url', publicUrl,
      '--peer', buyer + '@http://' + buyerBind);
    assert.equal(status.origin, publicUrl);

    // Without the CA in the trust store the public-CA mode refuses the proxy certificate.
    await assert.rejects(exchange(publicUrl, LISTINGS, { certificate: 'public' }), /certificate/);

    process.env.NODE_EXTRA_CA_CERTS = f('ca.pem'); // children read it at start-up
    const sellerPeer = seller + '@' + publicUrl, pin = '--peer-cert=' + seller + '=public', buyerOrigin = 'http://' + buyerBind;
    await start(children, '--bind', buyerBind, '--key', f('buyer-id'), '--peer=' + sellerPeer, pin);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length, 'buyer sees proxied seller');
    const frames = (await cli('buy', '--node', buyerOrigin, '--key', f('buyer-id'), '--cap', '4', '--prompt', 'through a tunnel',
      '--peer=' + sellerPeer, pin)).split('\n').map(JSON.parse);
    assert.equal(verify(frames.pop(), 'receipt', seller).simulatedCharged, 3);
    assert.equal(frames.map(x => verify(x, 'chunk', seller).text).join(''), 'mock: through a tunnel');

    // A wrong host name is still refused in public-CA mode.
    const wrongHost = 'https://127.0.0.1:' + proxyPort;
    await assert.rejects(cli('buy', '--node', buyerOrigin, '--key', f('buyer-id'), '--cap', '4', '--prompt', 'x',
      '--peer', seller + '@' + wrongHost, '--peer-cert=' + seller + '=public'));
  } finally {
    if (extraCA === undefined) delete process.env.NODE_EXTRA_CA_CERTS; else process.env.NODE_EXTRA_CA_CERTS = extraCA;
    proxy?.close();
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
  }
});

test('public-URL rule: loopback HTTP may advertise an HTTPS URL, never a plain HTTP one', async () => {
  const children = [];
  try {
    const [bind] = await ports(1);
    const key = join(await mkdtemp(join(tmpdir(), 'silkbroad-public-url-')), 'id');
    await cli('keygen', '--out', key);
    await assert.rejects(start(children, '--bind', bind, '--key', key, '--offer', '1', '--public-url', 'http://127.0.0.1:1'), /must be HTTPS/);
  } finally {
    await stopNodes(children);
  }
});
