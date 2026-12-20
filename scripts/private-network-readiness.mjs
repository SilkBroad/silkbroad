// Offline preparation only. No listener, remote endpoint, provider or settlement.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkListing, clock, decode, encode, envelopeID, loadKey, sha256, sign } from '../src/protocol.mjs';

assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--offline'),
  'usage: node scripts/private-network-readiness.mjs [--offline]');
process.umask(0o077);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(root, 'src/cli.mjs');
const folder = mkdtempSync(join(tmpdir(), 'silkbroad-private-readiness-'));
const guard = join(folder, 'guard.mjs'), attempts = join(folder, 'network-attempts');
const checks = [];

// Tripwires cover the built-in socket/HTTP/DNS entry points used by this project.
// This is an accidental-I/O check, not an OS sandbox for hostile code.
writeFileSync(guard, `
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const block = label => function () {
  appendFileSync(${JSON.stringify(attempts)}, label + '\\n', { mode: 0o600 });
  throw new Error('OFFLINE_NETWORK_ATTEMPT: ' + label);
};
net.Server.prototype.listen = block('listen');
net.Socket.prototype.connect = block('connect');
for (const api of [http, https]) for (const name of ['request', 'get']) api[name] = block(name);
tls.connect = block('tls.connect');
dgram.createSocket = block('dgram.createSocket');
for (const api of [dns, dnsPromises]) for (const name of Object.keys(api)) {
  if (/^(lookup|resolve|reverse)/.test(name) && typeof api[name] === 'function') api[name] = block('dns.' + name);
}
syncBuiltinESMExports();
`);

function run(args) {
  const result = spawnSync(process.execPath, ['--import', guard, ...args], {
    cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, 'CLI must exit within five seconds');
  return result;
}
function cli(label, args, error) {
  const result = run([cliPath, ...args]);
  assert.doesNotMatch(result.stderr, /OFFLINE_NETWORK_ATTEMPT/, label + ' attempted network I/O');
  assert.equal(result.status, error ? 1 : 0, label + ': ' + result.stderr);
  if (error) assert.match(result.stderr, error, label);
  checks.push(label);
  return result.stdout.trim();
}
function rejects(label, fn, error) {
  assert.throws(fn, error);
  checks.push(label);
}

try {
  const sellerFile = join(folder, 'seller.key'), buyerFile = join(folder, 'buyer.key');
  const verifierFile = join(folder, 'verifier.key');
  const seller = cli('seller keygen', ['keygen', '--out', sellerFile]);
  const buyer = cli('buyer keygen', ['keygen', '--out', buyerFile]);
  const verifier = cli('verifier keygen', ['keygen', '--out', verifierFile]);
  assert.equal(new Set([seller, buyer, verifier]).size, 3);
  assert.equal(cli('identity reload', ['id', '--key', sellerFile]), seller);

  // Positive controls show that the normal CLI reaches both tripwires for valid
  // loopback arguments. The tripwire throws before either operation takes place.
  for (const args of [
    ['list', '--node', 'http://127.0.0.1:43192'],
    ['serve', '--key', sellerFile, '--offer', '3', '--bind', '127.0.0.1:43191'],
  ]) {
    const result = run([cliPath, ...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /OFFLINE_NETWORK_ATTEMPT/);
  }
  assert.match(readFileSync(attempts, 'utf8'), /request/);
  assert.match(readFileSync(attempts, 'utf8'), /listen/);
  rmSync(attempts);
  checks.push('CLI dial/listen tripwire controls');

  for (const host of ['0.0.0.0', '10.77.0.2', 'localhost', '[::1]']) {
    cli('reject bind ' + host, ['serve', '--key', sellerFile, '--offer', '3', '--bind', host + ':43191'],
      /expected explicit HTTP\(S\) on 127\.0\.0\.1:PORT/);
  }
  for (const origin of ['http://10.77.0.2:43191', 'http://example.invalid:43191',
    'http://127.0.0.1:43191/path', 'http://127.0.0.1:43191?remote=1']) {
    cli('reject remote catalog or URL suffix', ['list', '--node', origin], /expected explicit HTTP\(S\)/);
  }
  cli('reject remote peer', ['serve', '--key', buyerFile, '--peer=' + seller + '@http://10.77.0.2:43191'],
    /expected explicit HTTP\(S\)/);
  cli('require HTTPS certificate pin', ['list', '--node', 'https://127.0.0.1:43192'], /requires a certificate pin/);

  const now = clock(), origin = 'https://127.0.0.1:43191';
  const offer = sign('listing', {
    side: 'offer', service: 'inference/mock-v1', origin,
    terms: { unit: 'simulated-credit/job', price: 3 }, details: { model: 'mock-echo', execution: 'mock' },
    issuedAt: now, expiresAt: now + 180,
  }, loadKey(sellerFile));
  const received = decode(encode(offer)); // synthetic file/wire bytes; no discovery
  checkListing(received, { now, peer: { id: seller, origin } });
  checks.push('same-origin signed listing survives offline byte handoff');
  rejects('rewritten tunnel port invalidates configured origin', () => checkListing(received,
    { now, peer: { id: seller, origin: 'https://127.0.0.1:44191' } }), /endpoint does not match/);
  rejects('wrong application identity rejected', () => checkListing(received,
    { now, peer: { id: buyer, origin } }), /unexpected signer/);
  rejects('expired listing rejected', () => checkListing(received,
    { now: now + 181, peer: { id: seller, origin } }), /expired message/);

  // Fabricated receipt: exercises artifact verification only; no job was run.
  const outputFile = join(folder, 'output.txt'), receiptFile = join(folder, 'receipt.json');
  const attestationFile = join(folder, 'attestation.json');
  const output = Buffer.from('{"privateLab":"synthetic offline fixture"}');
  const receipt = sign('receipt', {
    requestHash: sha256(Buffer.from('synthetic request; never sent')), seq: 1,
    outputHash: sha256(output), simulatedCharged: 3, settlement: 'local-simulation-only',
  }, loadKey(sellerFile));
  writeFileSync(outputFile, output);
  writeFileSync(receiptFile, Buffer.concat([encode(receipt), Buffer.from('\n')]));
  const attest = ['attest', '--key', verifierFile, '--seller=' + seller,
    '--receipt', receiptFile, '--output', outputFile];
  writeFileSync(attestationFile, cli('offline CLI attestation', attest) + '\n');
  const check = ['check-attestation', '--seller=' + seller, '--receipt', receiptFile,
    '--attestation', attestationFile];
  assert.deepEqual(JSON.parse(cli('offline CLI verification', [...check, '--verifier=' + verifier])),
    { method: 'json-object-v1', passes: true });
  cli('wrong verifier rejected', [...check, '--verifier=' + buyer], /unexpected signer/);
  cli('wrong seller rejected', [...check.filter(arg => arg !== '--seller=' + seller),
    '--seller=' + buyer, '--verifier=' + verifier], /unexpected signer/);
  writeFileSync(outputFile, '{}');
  cli('changed output rejected', attest, /output does not match receipt/);
  const alteredReceipt = sign('receipt', { ...receipt.body,
    requestHash: sha256(Buffer.from('different synthetic request')) }, loadKey(sellerFile));
  assert.notEqual(envelopeID(receipt), envelopeID(alteredReceipt));
  writeFileSync(receiptFile, encode(alteredReceipt));
  cli('attestation for another receipt rejected', [...check, '--verifier=' + verifier], /different receipt/);

  assert.equal(existsSync(attempts), false, 'unexpected network attempt recorded');
  console.log(JSON.stringify({
    mode: 'offline', passed: checks.length, checks,
    evidence: 'CLI socket and HTTP tripwires self-tested; zero subsequent network attempts',
    limits: 'Synthetic artifacts only. No cross-host, TLS handshake, discovery, streamed delivery or settlement proof.',
  }, null, 2));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
