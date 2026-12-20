import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { createPeerCard, checkPeerCard } from '../src/peer-card.mjs';
import { clock, decode, encode, loadKey, sha256, verify } from '../src/protocol.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/peer-card.mjs', import.meta.url));
let dir, oldTLS, newTLS, buyerTLS, sellerKey, buyerKey, seller, buyer, guard, attempts;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'silkbroad-peer-card-cli-'));
  [oldTLS, newTLS, buyerTLS] = await Promise.all(['old', 'new', 'buyer'].map(async name => {
    const cert = join(dir, name + '.pem'), key = join(dir, name + '-transport.key');
    await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
      '-subj', '/CN=SilkBroad card command fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', key, '-out', cert], { timeout: 5000 });
    return { cert, key };
  }));
  sellerKey = join(dir, 'seller-application.key'); buyerKey = join(dir, 'buyer-application.key');
  [seller, buyer] = await Promise.all([sellerKey, buyerKey].map(file => cli('keygen', '--out', file)));
  assert.notEqual(seller, buyer);
  guard = join(dir, 'guard.mjs'); attempts = join(dir, 'network-attempts');
  await writeFile(guard, `
import net from 'node:net'; import http from 'node:http'; import https from 'node:https';
import tls from 'node:tls'; import dgram from 'node:dgram'; import dns from 'node:dns';
import promises from 'node:dns/promises';
import { appendFileSync } from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const block = () => { appendFileSync(${JSON.stringify(attempts)}, 'attempt\\n'); throw new Error('CARD_NETWORK_ATTEMPT'); };
net.Server.prototype.listen = block; net.Socket.prototype.connect = block;
for (const api of [http, https]) { api.request = block; api.get = block; }
tls.connect = block; dgram.createSocket = block; globalThis.fetch = block;
for (const api of [dns, promises]) for (const name of Object.keys(api)) {
  if (/^(lookup|resolve|reverse)/.test(name) && typeof api[name] === 'function') api[name] = block;
}
syncBuiltinESMExports();
`);
});
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

async function cardCli(...args) {
  const { stdout, stderr } = await run(process.execPath, ['--import', guard, script, ...args],
    { timeout: 5000, maxBuffer: 64 * 1024 });
  assert.equal(stderr, '');
  return stdout;
}
async function rejectsCard(args, pattern) {
  await assert.rejects(cardCli(...args), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '', 'no success/card output on rejection');
    assert.doesNotMatch(error.stderr, /CARD_NETWORK_ATTEMPT/);
    assert.match(error.stderr, pattern);
    return true;
  });
}
const issue = (origin, deadline) => ['issue', '--key', sellerKey, '--endpoint', origin,
  '--certificate', newTLS.cert, '--expires-at', String(deadline)];
const check = (file, origin) => ['verify', '--card', file, '--known-key=' + seller,
  '--endpoint', origin, '--certificate', newTLS.cert];
async function snapshot() {
  return Object.fromEntries(await Promise.all((await readdir(dir)).sort().map(async file =>
    [file, sha256(await readFile(join(dir, file)))])));
}

test('offline card commands use bounded local inputs, exact identity/certificate/endpoint/deadline checks and no network or writes', async () => {
  await assert.rejects(run(process.execPath, ['--import', guard, '-e', "require('node:net').createServer().listen(0)"],
    { timeout: 5000 }), /CARD_NETWORK_ATTEMPT/);
  assert.match(await readFile(attempts, 'utf8'), /attempt/);
  await rm(attempts); // The self-test was blocked before a socket was opened.
  const origin = 'https://127.0.0.1:43191', deadline = clock() + 120;
  const card = join(dir, 'contact.card');
  const beforeIssue = await snapshot();
  const bytes = Buffer.from(await cardCli(...issue(origin, deadline)));
  assert.deepEqual(await snapshot(), beforeIssue, 'issuance writes only stdout');
  assert.equal(bytes.at(-1), '}'.charCodeAt(0), 'no trailing LF');
  assert.equal(checkPeerCard(bytes, { knownKey: seller, expectedEndpoint: origin,
    certificate: await readFile(newTLS.cert) }).expiresAt, deadline);
  await writeFile(card, bytes); // Caller explicitly saves the artifact, not the command.
  const beforeVerify = await snapshot();
  const verified = JSON.parse(await cardCli(...check(card, origin), '--not-after', String(deadline)));
  assert.equal(verified.status, 'verified');
  assert.equal(verified.publicKey, seller);
  assert.equal(verified.endpoint, origin);
  assert.equal(verified.expiresAt, deadline);
  assert.equal(verified.certificateSHA256,
    new X509Certificate(await readFile(newTLS.cert)).fingerprint256.replaceAll(':', '').toLowerCase());
  assert.deepEqual(await snapshot(), beforeVerify, 'verification does not install or modify files');
  // Simulate slow input ingestion crossing expiry without sleeping or changing
  // the system clock. Verification must use the clock after its local reads.
  const lateClock = join(dir, 'late-clock.mjs');
  await writeFile(lateClock, `
import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const read = fs.readSync;
fs.readSync = (...args) => { const count = read(...args); Date.now = () => ${(deadline + 1) * 1000}; return count; };
syncBuiltinESMExports();
`);
  await assert.rejects(run(process.execPath, ['--import', guard, '--import', lateClock, script, ...check(card, origin)],
    { timeout: 5000 }), error => {
    assert.equal(error.code, 1); assert.equal(error.stdout, ''); assert.match(error.stderr, /expired message/);
    return true;
  });
  await rejectsCard(check(card, origin).map(x => x === '--known-key=' + seller ? '--known-key=' + buyer : x), /unexpected application key/);
  await rejectsCard(check(card, 'https://127.0.0.1:43192'), /unexpected endpoint/);
  await rejectsCard(check(card, 'https://example.invalid:43191'), /unexpected endpoint/);
  await rejectsCard(check(card, 'http://example.invalid:43191'), /127\.0\.0\.1:PORT/);
  await rejectsCard(check(card, origin).map(x => x === newTLS.cert ? oldTLS.cert : x), /unexpected certificate/);
  await rejectsCard([...check(card, origin), '--not-after', String(deadline - 1)], /exceeds verification deadline/);
  await rejectsCard(issue(origin, clock() - 1), /invalid peer card TTL/);
  await rejectsCard(issue(origin, clock() + 600), /invalid peer card TTL/);
  await rejectsCard(issue(origin, '1.5'), /positive integer Unix seconds/);
  await rejectsCard([...check(card, origin), '--now', '1'], /unknown option --now/);
  await rejectsCard([...check(card, origin), '--install', 'pin.pem'], /unknown option --install/);
  await rejectsCard([...check(card, origin), '--known-key=' + seller], /duplicate option/);
  await rejectsCard(['verify'], /missing --card/);
  const invalid = join(dir, 'invalid.card');
  await writeFile(invalid, createPeerCard({ key: loadKey(sellerKey), endpoint: origin,
    certificate: await readFile(newTLS.cert), now: clock() - 120, ttl: 60 }));
  await rejectsCard(check(invalid, origin), /expired message/);
  await writeFile(invalid, encode({ ...decode(bytes), expiresAt: deadline - 1 }));
  await rejectsCard(check(invalid, origin), /invalid peer card signature/);
  await writeFile(invalid, Buffer.concat([bytes, Buffer.from('\n')]));
  await rejectsCard(check(invalid, origin), /non-canonical JSON/);
  await writeFile(invalid, Buffer.alloc(1025));
  await rejectsCard(check(invalid, origin), /regular file of at most 1024 bytes/);
  await rejectsCard(check(dir, origin), /expected regular file/);
  assert.equal((await readdir(dir)).includes('network-attempts'), false);
});

test('a card verified by the offline command assists an explicit local pin installation and same-identity TLS rotation',
  { timeout: 45000 }, async t => {
    const sellers = [], buyers = [];
    try {
      const [sellerBind, buyerBind] = await ports(2);
      const S = 'https://' + sellerBind, B = 'https://' + buyerBind;
      const installed = join(dir, 'explicitly-installed.pem'), card = join(dir, 'rotation.card');
      const original = await readFile(oldTLS.cert), candidate = await readFile(newTLS.cert);
      await writeFile(installed, original, { mode: 0o600 }); // Initial lab setup only.
      const sellerStart = (tls, price) => start(sellers, '--key', sellerKey, '--bind', sellerBind,
        '--offer', String(price), '--tls-cert', tls.cert, '--tls-key', tls.key,
        '--peer=' + buyer + '@' + B, '--peer-cert=' + buyer + '=' + buyerTLS.cert);
      const buyerStart = () => start(buyers, '--key', buyerKey, '--bind', buyerBind,
        '--bid', 'Synthetic card rotation', '--bid-max', '4', '--tls-cert', buyerTLS.cert,
        '--tls-key', buyerTLS.key, '--peer=' + seller + '@' + S, '--peer-cert=' + seller + '=' + installed);
      const catalog = async () => JSON.parse(await cli('list', '--node', B, '--node-cert', buyerTLS.cert));
      const buy = file => cli('buy', '--node', B, '--node-cert', buyerTLS.cert, '--key', buyerKey,
        '--peer=' + seller + '@' + S, '--peer-cert=' + seller + '=' + file,
        '--cap', '4', '--prompt', 'Synthetic card assisted rotation');
      async function trade(price) {
        const frames = (await buy(installed)).split('\n').map(JSON.parse);
        const receipt = verify(frames.pop(), 'receipt', seller);
        const output = frames.map((env, seq) => {
          const chunk = verify(env, 'chunk', seller);
          assert.equal(chunk.seq, seq); assert.equal(chunk.requestHash, receipt.requestHash);
          return chunk.text;
        }).join('');
        assert.equal(output, 'mock: Synthetic card assisted rotation');
        assert.equal(receipt.seq, frames.length); assert.equal(receipt.outputHash, sha256(Buffer.from(output)));
        assert.equal(receipt.simulatedCharged, price); assert.equal(receipt.settlement, 'local-simulation-only');
      }
      const [initialSeller] = await Promise.all([sellerStart(oldTLS, 3), buyerStart()]);
      assert.equal(initialSeller.id, seller);
      await eventually(async () => (await catalog()).some(env => env.publicKey === seller), 'baseline discovery');
      await trade(3);
      const deadline = clock() + 120;
      await writeFile(card, await cardCli(...issue(S, deadline)));
      await stopNodes([sellers.at(-1)]);
      const rotated = await sellerStart(newTLS, 2); // Price is a deterministic fresh-offer marker.
      assert.equal(rotated.id, seller); assert.equal(rotated.origin, S);
      async function stalePinFails() {
        await assert.rejects(buy(oldTLS.cert), error => {
          assert.equal(error.code, 1); assert.match(error.stderr, /certificate/i); assert.equal(error.stdout, '');
          return true;
        });
      }
      await stalePinFails();
      const verified = JSON.parse(await cardCli(...check(card, S), '--not-after', String(deadline)));
      assert.equal(verified.publicKey, seller); assert.equal(verified.endpoint, S);
      assert.equal(verified.certificateSHA256, sha256(new X509Certificate(candidate).raw));
      assert.deepEqual(await readFile(installed), original, 'successful verification does not install the replacement');
      await stalePinFails();
      t.diagnostic('Offline command authenticated the replacement against the known seller pin; installed TLS pin remained unchanged.');

      // Explicit operator step, outside the command. Check the exact bytes and
      // deadline at handoff; no path supplied by the card is used for installation.
      assert.deepEqual(await readFile(newTLS.cert), candidate);
      assert.ok(clock() < verified.expiresAt);
      await writeFile(installed, candidate, { mode: 0o600 });
      await stopNodes([buyers.at(-1)]);
      const restarted = await buyerStart(); assert.equal(restarted.id, buyer);
      await eventually(async () => (await catalog()).some(env => env.publicKey === seller && env.body.terms.price === 2),
        'fresh discovery after explicit pin installation and restart');
      await trade(2);
      await stalePinFails();
      assert.equal((await readdir(dir)).includes('network-attempts'), false);
      t.diagnostic('Explicit lab pin installation and buyer restart restored a signed trade under the unchanged seller identity; stale pin still failed.');
    } finally { await stopNodes([...sellers, ...buyers]); }
  });
