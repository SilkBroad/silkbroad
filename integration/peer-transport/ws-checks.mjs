// WebSocket entry points: a node listens for WebSocket on loopback, a TLS tunnel publishes it as /dns4/HOST/tcp/443/wss.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { createServer as createTLSServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicID } from '../../src/protocol.mjs';
import { mock } from '../../src/inference.mjs';
import { checkRoute, peerID } from './transport.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
const pem = k => k.export({ format: 'pem', type: 'pkcs8' });
const services = [mock.id];

test('routes may name a loopback WebSocket or a public wss entry point on 443, nothing wider', () => {
  const seller = publicID(key()), relay = peerID(publicID(key())), id = peerID(seller);
  for (const ok of [`/ip4/127.0.0.1/tcp/4001/ws/p2p/${id}`, `/dns4/hub.example.org/tcp/443/wss/p2p/${id}`,
    `/dns4/hub.example.org/tcp/443/tls/ws/p2p/${id}`]) assert.equal(checkRoute(ok, seller).toString(), ok);
  const via = `/dns4/relay.example.org/tcp/443/wss/p2p/${relay}/p2p-circuit/p2p/${id}`;
  assert.equal(checkRoute(via, seller, [relay]).toString(), via);
  assert.throws(() => checkRoute(via, seller), /pinned/);
  for (const bad of [`/dns4/hub.example.org/tcp/8443/wss/p2p/${id}`, `/dns4/hub.example.org/tcp/443/ws/p2p/${id}`,
    `/dns4/hub.example.org/tcp/443/p2p/${id}`, `/dns4/10.0.0.1/tcp/443/wss/p2p/${id}`, `/dns4/localhost/tcp/443/wss/p2p/${id}`,
    `/dns4/Hub.Example.org/tcp/443/wss/p2p/${id}`, `/dns6/hub.example.org/tcp/443/wss/p2p/${id}`,
    `/ip4/10.0.0.1/tcp/4001/ws/p2p/${id}`, `/dns4/hub.example.org/tcp/443/wss`]) assert.throws(() => checkRoute(bad, seller), bad);
});

test('an open gossip hub on a loopback WebSocket relays listings', async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, CATALOG } = await import('../../src/transport.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const [hub, seller, buyer] = [key(), key(), key()], [idh, ids] = [hub, seller].map(publicID);
  const http = [], p2p = [];
  try {
    http.push(await startNode({ key: hub, listen: '127.0.0.1:0', peers: [], demand: 'relay', bidMax: 1 }));
    http.push(await startNode({ key: seller, listen: '127.0.0.1:0', peers: [], price: 3 }));
    http.push(await startNode({ key: buyer, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5 }));
    p2p.push(await serveOverPeerTransport({ key: hub, http: http[0], openGossip: true, services, wsPort: 0 }));
    assert.match(p2p[0].wsRoute, new RegExp(`^/ip4/127\\.0\\.0\\.1/tcp/\\d+/ws/p2p/${peerID(idh)}$`));
    assert.doesNotMatch(p2p[0].route, /\/ws/);
    for (const [k, h] of [[seller, http[1]], [buyer, http[2]]])
      p2p.push(await serveOverPeerTransport({ key: k, http: h, gossipPeers: [{ id: idh, route: p2p[0].wsRoute }], services }));
    const offer = await waitFor(async () => (await getJSON(http[2].origin, CATALOG)).find(l => l.publicKey === ids && l.body.side === 'offer'));
    assert.deepEqual(offer, http[1].listings().find(l => l.body.side === 'offer'));
  } finally {
    await Promise.all(p2p.map(p => p.stop()));
    await Promise.all(http.map(h => h.stop()));
  }
});

// The tunnel stand-in: TLS on 443 for a DNS name, forwarding plain bytes to the hub's loopback WebSocket (what cloudflared does).
const canBind443 = await new Promise(resolve => {
  const probe = createServer().once('error', () => resolve(false)).listen(443, '127.0.0.1', () => probe.close(() => resolve(true)));
});
test('a peer reaches the hub through a TLS entry point at /dns4/HOST/tcp/443/wss', { skip: !canBind443 && 'cannot bind port 443' }, async () => {
  const { startNode } = await import('../../src/node.mjs');
  const { getJSON, CATALOG } = await import('../../src/transport.mjs');
  const { serveOverPeerTransport } = await import('./cli.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-wss-'));
  const host = 'hub.silkbroad.test'; // mapped to 127.0.0.1 in the child process only
  const [hub, seller] = [key(), key()], idh = publicID(hub), ids = publicID(seller);
  let tunnel, child, p2p, http;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt')], { stdio: 'ignore' });
    http = await startNode({ key: hub, listen: '127.0.0.1:0', peers: [], demand: 'buyer', bidMax: 5 });
    p2p = await serveOverPeerTransport({ key: hub, http, openGossip: true, services, wsPort: 0 });
    const wsPort = Number(/\/tcp\/(\d+)\/ws\//.exec(p2p.wsRoute)[1]);
    tunnel = createTLSServer({ key: readFileSync(join(dir, 'tls.key')), cert: readFileSync(join(dir, 'tls.crt')) },
      socket => socket.pipe(connect(wsPort, '127.0.0.1')).pipe(socket).on('error', () => socket.destroy()));
    await new Promise(resolve => tunnel.listen(443, '127.0.0.1', resolve));
    const route = `/dns4/${host}/tcp/443/wss/p2p/${peerID(idh)}`;
    // The seller runs in its own process, so it trusts the test certificate and resolves the test name without touching this one.
    const script = `
      import dns from 'node:dns';
      const lookup = dns.lookup;
      dns.lookup = (name, options, callback) => name === ${JSON.stringify(host)}
        ? (typeof options === 'function' ? options : callback)(null, ...(options?.all ? [[{ address: '127.0.0.1', family: 4 }]] : ['127.0.0.1', 4]))
        : lookup(name, options, callback);
      const { createPrivateKey } = await import('node:crypto');
      const { startNode } = await import(${JSON.stringify(new URL('../../src/node.mjs', import.meta.url).href)});
      const { serveOverPeerTransport } = await import(${JSON.stringify(new URL('./cli.mjs', import.meta.url).href)});
      const key = createPrivateKey(process.env.SELLER_KEY);
      const http = await startNode({ key, listen: '127.0.0.1:0', peers: [], price: 3 });
      await serveOverPeerTransport({ key, http, gossipPeers: [{ id: process.env.HUB, route: process.env.ROUTE }], services: [process.env.SERVICE] });
      console.log('ready');`;
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(dir, 'tls.crt'), SELLER_KEY: pem(seller), HUB: idh, ROUTE: route, SERVICE: mock.id };
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY']) delete env[name];
    child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const offer = await waitFor(async () => (await getJSON(http.origin, CATALOG)).find(l => l.publicKey === ids && l.body.side === 'offer'), 15000);
    assert.ok(offer, 'seller listing arrived over wss: ' + stderr.slice(-500));
  } finally {
    child?.kill();
    tunnel?.close();
    await p2p?.stop();
    await http?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(check, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value || Date.now() > end) return value;
    await new Promise(r => setTimeout(r, 100));
  }
}
