import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer as createSecureServer } from 'node:https';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { closeConnections, connectionStats, exchange, getJSON, LISTINGS, readJSON, sendJSON } from '../src/transport.mjs';

const run = promisify(execFile);
async function certificate(dir, name) {
  const cert = join(dir, name + '.pem'), key = join(dir, name + '.key');
  await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
    '-subj', '/CN=SilkBroad reuse test', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  return { cert: await readFile(cert), key: await readFile(key) };
}
async function serve(server) {
  const seen = { connections: 0, handshakes: 0, requests: 0 };
  server.on('connection', () => seen.connections++);
  server.on('secureConnection', () => seen.handshakes++);
  server.on('request', async (req, res) => {
    seen.requests++;
    if (req.method === 'POST') sendJSON(res, 200, await readJSON(req));
    else sendJSON(res, 200, []);
  });
  server.keepAliveTimeout = 6000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return seen;
}

test('repeated jobs and polls to one pinned TLS peer share one handshake', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-reuse-'));
  const [peer, other] = await Promise.all([certificate(dir, 'peer'), certificate(dir, 'other')]);
  const server = createSecureServer({ cert: peer.cert, key: peer.key, minVersion: 'TLSv1.3' });
  const seen = await serve(server);
  const origin = 'https://127.0.0.1:' + server.address().port;
  try {
    for (let i = 0; i < 5; i++) assert.deepEqual(await getJSON(origin, LISTINGS, undefined, 750, peer.cert), []);
    for (let i = 0; i < 3; i++) {
      const response = await exchange(origin, '/v1/jobs', { method: 'POST', payload: { n: i }, certificate: peer.cert });
      assert.deepEqual(await readJSON(response), { n: i });
    }
    assert.equal(seen.requests, 8);
    assert.equal(seen.handshakes, 1, 'later requests reuse the first TLS connection');
    assert.equal(seen.connections, 1);
    // A different pin for the same origin never rides the pooled, already-verified connection.
    await assert.rejects(getJSON(origin, LISTINGS, undefined, 750, other.cert), /certificate|self.signed|verify/i);
    assert.equal(seen.requests, 8);
  } finally {
    closeConnections();
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a pooled connection the peer closed is retried once on a fresh one', async () => {
  const server = createServer();
  const seen = await serve(server);
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    await getJSON(origin, LISTINGS);
    assert.equal(connectionStats().open, 1, 'idle socket kept in the pool');
    // Simulate the peer dropping the idle socket without the client noticing yet.
    server.closeAllConnections();
    assert.deepEqual(await getJSON(origin, LISTINGS), []);
    assert.equal(seen.requests, 2);
  } finally {
    closeConnections();
    server.close();
  }
});
