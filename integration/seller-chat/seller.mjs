import { createReadStream } from 'node:fs';
import { readFile, lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, dirname, sep } from 'node:path';
import { createHash, generateKeyPairSync, createPrivateKey, X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { startNode } from '../../src/node.mjs';
import { insist, integer, keys, loopback, publicID, publicKey, MAX_CREDITS } from '../../src/protocol.mjs';
import { exchange } from '../../src/transport.mjs';
import { createChatAdapter, modelMetadata } from './adapter.mjs';

const MAX_RUNTIME_BYTES = 1024 ** 3, MAX_WEIGHTS_BYTES = 2 * 1024 ** 3;
function absolute(p) { insist(typeof p === 'string' && isAbsolute(p), 'absolute_cached_path_required'); return p; }
function relativeFile(p) { insist(typeof p === 'string' && p.length > 0 && !isAbsolute(p) && !p.split(/[\\/]/).some(x => !x || x === '.' || x === '..'), 'unsafe_runtime_path'); return p; }
function digest(p) { insist(typeof p === 'string' && /^[0-9a-f]{64}$/.test(p), 'sha256_pin_required'); return p; }
async function hashFile(file, maxBytes) {
  const stat = await lstat(file); insist(stat.isFile() && stat.size > 0 && stat.size <= maxBytes, 'cached_file_bound');
  const hash = createHash('sha256'); let total = 0;
  for await (const b of createReadStream(file)) { total += b.length; insist(total <= maxBytes, 'cached_file_bound'); hash.update(b); }
  return hash.digest('hex');
}
export async function verifyCachedAssets({ runtime, model }) {
  keys(runtime, 'directory', 'binary', 'manifestPath', 'manifestSha256', 'build');
  keys(model, 'id', 'revision', 'weightsPath', 'weightsSha256', 'quantization', 'template');
  const metadata = modelMetadata({ id: model.id, revision: model.revision, weightsSha256: model.weightsSha256, quantization: model.quantization, template: model.template });
  absolute(runtime.directory); absolute(runtime.manifestPath); absolute(model.weightsPath); relativeFile(runtime.binary); digest(runtime.manifestSha256);
  insist(typeof runtime.build === 'string' && /^[A-Za-z0-9._/+ -]{1,80}$/.test(runtime.build), 'runtime_build_required');
  const manifestStat = await lstat(runtime.manifestPath); insist(manifestStat.isFile() && manifestStat.size > 0 && manifestStat.size <= 1024 * 1024, 'runtime_manifest_byte_bound');
  const manifestBytes = await readFile(runtime.manifestPath); insist(manifestBytes.length <= 1024 * 1024 && createHash('sha256').update(manifestBytes).digest('hex') === runtime.manifestSha256, 'runtime_manifest_pin_mismatch');
  const files = JSON.parse(manifestBytes); insist(files && typeof files === 'object' && !Array.isArray(files), 'invalid_runtime_manifest');
  const names = Object.keys(files); insist(names.length > 0 && names.length <= 256, 'invalid_runtime_manifest');
  const root = await realpath(runtime.directory), actual = []; let visited = 0;
  async function walk(prefix = '', depth = 0) {
    insist(depth <= 8, 'runtime_directory_depth'); const entries = await readdir(join(root, prefix)); insist(entries.length <= 512, 'runtime_entry_bound');
    for (const name of entries) { insist(++visited <= 512, 'runtime_entry_bound'); const p = join(prefix, name), stat = await lstat(join(root, p)); if (stat.isDirectory()) await walk(p, depth + 1); else actual.push(p); }
  }
  await walk(); insist(actual.length === names.length && actual.every(x => Object.hasOwn(files, x)), 'runtime_file_set_mismatch');
  let total = 0;
  for (const name of names) {
    relativeFile(name); const expected = files[name], full = join(root, name), stat = await lstat(full);
    if (expected.type === 'file') {
      keys(expected, 'type', 'sha256'); digest(expected.sha256); total += stat.size; insist(total <= MAX_RUNTIME_BYTES, 'runtime_byte_bound');
      insist(await hashFile(full, 256 * 1024 * 1024) === expected.sha256, 'runtime_file_pin_mismatch');
    } else {
      keys(expected, 'type', 'target'); insist(expected.type === 'symlink' && stat.isSymbolicLink() && typeof expected.target === 'string' && !isAbsolute(expected.target) && await readlink(full) === expected.target, 'runtime_symlink_pin_mismatch');
      const target = await realpath(full); insist(target.startsWith(root + sep) && (await lstat(target)).isFile(), 'runtime_symlink_escape');
    }
  }
  insist(files[runtime.binary]?.type === 'file', 'binary_must_be_pinned_regular_file');
  const binary = join(root, runtime.binary); insist((await lstat(binary)).mode & 0o111, 'runtime_binary_not_executable');
  insist(await hashFile(model.weightsPath, MAX_WEIGHTS_BYTES) === metadata.weightsSha256, 'weights_pin_mismatch');
  return { binary, directory: root, weightsPath: model.weightsPath, model: metadata,
    runtimeManifestSha256: runtime.manifestSha256, runtimeBuild: runtime.build };
}
function pemBytes(value) {
  insist(typeof value === 'string' || Buffer.isBuffer(value), 'tls_pem_string_or_buffer_required');
  const bytes = Buffer.from(value); insist(bytes.length > 0 && bytes.length <= 64 * 1024, 'tls_pem_byte_bound'); return bytes;
}
function certificate(value) {
  const bytes = pemBytes(value), text = bytes.toString('utf8'), blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  insist(blocks?.length === 1 && text.trim() === blocks[0], 'one_public_certificate_required');
  let identity; try { identity = new X509Certificate(bytes); } catch { throw new Error('invalid_tls_certificate'); }
  const now = Date.now(); insist(Date.parse(identity.validFrom) <= now && now < Date.parse(identity.validTo), 'tls_certificate_outside_validity');
  insist(identity.checkIP('127.0.0.1') === '127.0.0.1', 'loopback_certificate_san_required');
  return { bytes: Buffer.from(identity.toString()), identity };
}
function transportOptions(tls, buyerPeer) {
  publicKey(buyerPeer?.id); loopback(buyerPeer?.origin);
  if (tls === undefined) {
    keys(buyerPeer, 'id', 'origin'); insist(buyerPeer.origin.startsWith('http://127.0.0.1:'), 'http_profile_requires_http_buyer');
    return { scheme: 'http', peer: { ...buyerPeer } };
  }
  keys(tls, 'cert', 'key'); keys(buyerPeer, 'id', 'origin', 'certificate');
  insist(buyerPeer.origin.startsWith('https://127.0.0.1:'), 'tls_profile_requires_pinned_https_buyer');
  const local = certificate(tls.cert), key = pemBytes(tls.key), remote = certificate(buyerPeer.certificate);
  let privateKey; try { privateKey = createPrivateKey(key); } catch { throw new Error('invalid_tls_private_key'); }
  insist(local.identity.checkPrivateKey(privateKey), 'tls_certificate_key_mismatch');
  createSecureContext({ cert: local.bytes, key, minVersion: 'TLSv1.3' });
  return { scheme: 'https', tls: { cert: local.bytes, key }, peer: { id: buyerPeer.id, origin: buyerPeer.origin, certificate: remote.bytes },
    certificateSha256: createHash('sha256').update(local.identity.raw).digest('hex') };
}
async function freePort() { const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening'); const port = s.address().port; await new Promise(r => s.close(r)); return port; }

// One reusable seller plus one owned daemon. Operators compose separate processes; this is not a supervisor.
export async function startChatSeller(options) {
  const allowed = new Set(['runtime', 'model', 'buyerPeer', 'simulatedPrice', 'key', 'listen', 'lifetimeMs', 'startupTimeoutMs', 'onEvent', 'tls']);
  insist(options && Object.keys(options).every(k => allowed.has(k)), 'unexpected_seller_option');
  const { runtime, model, buyerPeer, simulatedPrice, key = generateKeyPairSync('ed25519').privateKey,
    listen = '127.0.0.1:0', lifetimeMs = 180_000, startupTimeoutMs = 30_000, onEvent = () => {}, tls } = options;
  const transport = transportOptions(tls, buyerPeer); loopback(transport.scheme + '://' + listen, true);
  integer(simulatedPrice, 0, MAX_CREDITS, 'simulated price'); integer(lifetimeMs, 1000, 600_000, 'seller lifetime'); integer(startupTimeoutMs, 100, 30_000, 'startup timeout');
  const id = publicID(key); insist(id !== buyerPeer.id && typeof onEvent === 'function', 'invalid_seller_identity_or_observer');
  const emit = e => { try { onEvent(e); } catch {} };
  const pins = await verifyCachedAssets({ runtime: { ...runtime }, model: { ...model } });
  const port = await freePort(), args = ['-m', pins.weightsPath, '--alias', pins.model.id, '--host', '127.0.0.1', '--port', String(port),
    '-c', '8192', '-t', '2', '-tb', '2', '-b', '128', '-ub', '128', '-ngl', '0', '-np', '1', '-n', '128', '--offline', '--no-webui', '--no-warmup', '--no-context-shift'];
  const child = spawn(pins.binary, args, { stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'), HOME: '/nonexistent', TMPDIR: '/tmp', LC_ALL: 'C', LD_LIBRARY_PATH: pins.directory } });
  let spawnError, node, lifetime, stopping; const daemonClosed = new Promise(r => child.once('close', r));
  child.once('error', error => { spawnError = error; }); child.stderr.on('data', () => {});
  let resolveClosed; const closed = new Promise(r => { resolveClosed = r; });
  async function stop(reason = 'operator') {
    if (stopping) return stopping;
    stopping = (async () => {
      clearTimeout(lifetime); let sellerStopped = !node;
      try { if (node) { await node.stop(); sellerStopped = true; } }
      finally {
        let kill;
        if (child.pid && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); kill = setTimeout(() => child.kill('SIGKILL'), 2000); }
        try { await daemonClosed; } finally { clearTimeout(kill); }
        const result = { reason, sellerStopped, daemonExitCode: child.exitCode, daemonSignal: child.signalCode, privateKeysPersisted: false };
        emit({ type: 'seller_stopped', at: new Date().toISOString(), ...result }); resolveClosed(result);
      }
      return closed;
    })(); return stopping;
  }
  try {
    emit({ type: 'daemon_starting', at: new Date().toISOString(), model: pins.model.id });
    const deadline = Date.now() + startupTimeoutMs; let ready = false;
    while (Date.now() < deadline) {
      insist(!spawnError && child.exitCode === null && child.signalCode === null, 'daemon_startup_failed');
      try { const r = await exchange('http://127.0.0.1:' + port, '/health', { timeout: Math.min(400, startupTimeoutMs) }); ready = r.statusCode === 200; r.destroy(); } catch {}
      if (ready) break; await sleep(25);
    }
    insist(ready && child.exitCode === null && child.signalCode === null, 'daemon_startup_timeout');
    const adapter = createChatAdapter({ model: pins.model, port, capacityGroup: 'seller-' + id.slice(0, 16), sharedDaemon: false, onEvent: emit });
    adapter.details.runtimeManifestSha256 = pins.runtimeManifestSha256; adapter.details.runtimeBuild = pins.runtimeBuild;
    node = await startNode({ key, listen, peers: [transport.peer], tls: transport.tls, price: simulatedPrice, adapter });
    insist(child.exitCode === null && child.signalCode === null, 'daemon_exited_during_seller_start');
    child.once('exit', () => { if (!stopping) void stop('daemon-exited').catch(() => {}); });
    lifetime = setTimeout(() => { void stop('lifetime-expired').catch(() => {}); }, lifetimeMs);
    const expiresAt = new Date(Date.now() + lifetimeMs).toISOString(); emit({ type: 'seller_ready', at: new Date().toISOString(), id: node.id, origin: node.origin, expiresAt });
    return { id: node.id, origin: node.origin, details: { ...adapter.details }, expiresAt,
      ...(transport.certificateSha256 ? { tlsCertificateSha256: transport.certificateSha256 } : {}), daemonPid: child.pid, daemonPort: port, stop, closed };
  } catch (error) { await stop('startup-failed'); throw error; }
}
