// One local fixture. Separate homes are organizational isolation, not OS users.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eventually, ports, stopNodes } from '../support/local-demo.mjs';
import { checkListing, clock, sha256, verify } from '../src/protocol.mjs';

const invoke = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const cardCommand = fileURLToPath(new URL('./peer-card.mjs', import.meta.url));
const prompt = 'Independent lab synthetic greeting';
const cap = 4;
const publicNames = ['contact.card', 'tls.pem'];

async function run(role, executable, args) {
  const { stdout } = await invoke(executable, args, {
    cwd: role.home, env: role.env, timeout: 8000, maxBuffer: 64 * 1024,
  });
  return stdout;
}
const command = (role, ...args) => run(role, process.execPath, [cli, ...args]);
const contactPath = (role, remote, name) => join(role.home, 'contacts', remote.name, name);
async function rejected(role, args, pattern) {
  await assert.rejects(command(role, ...args), error => {
    assert.equal(error.code, 1); assert.equal(error.stdout, ''); assert.match(error.stderr, pattern);
    return true;
  });
}
async function keyInventory(role) {
  assert.deepEqual((await readdir(role.keys)).sort(), ['application.key', 'tls.key']);
  assert.equal((await stat(role.home)).mode & 0o777, 0o700);
  assert.equal((await stat(role.keys)).mode & 0o777, 0o700);
  return Promise.all(['application.key', 'tls.key'].map(async name => {
    const s = await stat(join(role.keys, name), { bigint: true });
    assert.ok(s.isFile()); assert.equal(s.mode & 0o777n, 0o600n); assert.equal(s.nlink, 1n);
    return { inode: `${s.dev}:${s.ino}`, size: String(s.size), modified: String(s.mtimeNs) };
  }));
}
async function serve(role, peers, extra) {
  // This list comes from explicit fixture configuration, never a received card
  // or referral. Each process gets only its own private paths and public pins.
  const args = [cli, 'serve', '--key', role.key, '--bind', role.bind,
    '--tls-cert', join(role.public, 'tls.pem'), '--tls-key', join(role.keys, 'tls.key'), ...extra];
  for (const peer of peers) args.push('--peer=' + peer.id + '@' + peer.origin,
    '--peer-cert=' + peer.id + '=' + contactPath(role, peer, 'tls.pem'));
  role.configured = peers.map(peer => peer.name);
  const child = spawn(process.execPath, args, { cwd: role.home, env: role.env, stdio: ['ignore', 'pipe', 'pipe'] });
  role.children.push(child);
  const ready = await new Promise((resolve, reject) => {
    let output = '', errors = '', settled = false;
    const timer = setTimeout(() => fail(new Error('peer startup timed out')), 6000);
    function fail(error) { if (!settled) { settled = true; clearTimeout(timer); reject(error); } }
    child.once('error', fail);
    child.once('exit', code => fail(new Error('peer exited ' + code + ': ' + errors)));
    child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-8192); });
    child.stdout.on('data', bytes => {
      if (settled) return;
      output += bytes;
      if (output.length > 8192) { fail(new Error('oversized startup output')); return; }
      if (!output.includes('\n')) return;
      try {
        const value = JSON.parse(output.split('\n', 1)[0]);
        assert.equal(value.status, 'listening'); assert.equal(value.id, role.id); assert.equal(value.origin, role.origin);
        settled = true; clearTimeout(timer); resolve(value);
      } catch (error) { fail(error); }
    });
  });
  return { ...ready, pid: child.pid };
}

async function main() {
  assert.equal(process.argv.length, 2, 'usage: node scripts/independent-peer-smoke.mjs');
  const root = await mkdtemp(join(tmpdir(), 'silkbroad-independent-'));
  const parentHome = process.env.HOME;
  const roles = [];
  try {
    const binds = await ports(3);
    const expiresAt = clock() + 180;
    for (const [i, name] of ['buyer', 'seller', 'bootstrap'].entries()) {
      const home = join(root, name), keys = join(home, 'keys'), exported = join(home, 'public'), temp = join(home, 'tmp');
      for (const path of [home, keys, exported, temp, join(home, 'contacts')]) await mkdir(path, { mode: 0o700 });
      const role = { name, home, keys, public: exported, bind: binds[i], origin: 'https://' + binds[i],
        key: join(keys, 'application.key'), children: [],
        // Only these role-local environment values are passed. Parent HOME,
        // proxy settings, credential variables and agent sockets are not inherited.
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: temp,
          XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
          XDG_DATA_HOME: join(home, '.local', 'share'), LANG: 'C.UTF-8' } };
      roles.push(role);
      const probe = JSON.parse(await run(role, process.execPath, ['-e',
        'console.log(JSON.stringify({home:process.env.HOME,cwd:process.cwd(),uid:process.getuid()}))']));
      assert.equal(probe.home, home); assert.equal(probe.cwd, home); role.uid = probe.uid;
      role.id = (await command(role, 'keygen', '--out', role.key)).trim();
      await run(role, 'openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
        '-subj', '/CN=SilkBroad independent lab', '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', join(keys, 'tls.key'), '-out', join(exported, 'tls.pem')]);
      await chmod(join(keys, 'tls.key'), 0o600);
      await writeFile(join(exported, 'contact.card'), await run(role, process.execPath, [cardCommand,
        'issue', '--key', role.key, '--endpoint', role.origin, '--certificate', join(exported, 'tls.pem'),
        '--expires-at', String(expiresAt)]), { mode: 0o600, flag: 'wx' });
      role.originalKeys = await keyInventory(role);
      assert.deepEqual((await readdir(exported)).sort(), publicNames);
    }
    const [buyer, seller, bootstrap] = roles;
    assert.equal(new Set(roles.map(role => role.home)).size, 3);
    assert.equal(new Set(roles.map(role => role.id)).size, 3);
    assert.equal(new Set(roles.flatMap(role => role.originalKeys.map(key => key.inode))).size, 6);

    // Fixture identities/endpoints were established above, independently of any
    // received artifact. Verification checks their binding, not initial trust.
    const exchanges = [[buyer, seller], [seller, buyer], [bootstrap, seller], [buyer, bootstrap]];
    for (const [recipient, sender] of exchanges) {
      await mkdir(join(recipient.home, 'contacts', sender.name), { mode: 0o700 });
      for (const name of publicNames) {
        const source = join(sender.public, name), target = contactPath(recipient, sender, name);
        assert.doesNotMatch(await readFile(source, 'utf8'), /PRIVATE KEY/);
        await copyFile(source, target);
        assert.deepEqual(await readFile(target), await readFile(source));
      }
      const checked = JSON.parse(await run(recipient, process.execPath, [cardCommand,
        'verify', '--card', contactPath(recipient, sender, 'contact.card'), '--known-key=' + sender.id,
        '--endpoint', sender.origin, '--certificate', contactPath(recipient, sender, 'tls.pem'),
        '--not-after', String(expiresAt)]));
      assert.equal(checked.status, 'verified'); assert.equal(checked.publicKey, sender.id);
      assert.equal(checked.endpoint, sender.origin);
      assert.deepEqual((await readdir(join(recipient.home, 'contacts', sender.name))).sort(), publicNames);
    }
    const listingArgs = role => ['list', '--node', role.origin, '--node-cert', join(role.public, 'tls.pem')];
    const catalog = async role => JSON.parse(await command(role, ...listingArgs(role)));
    const buyArgs = ['buy', '--node', buyer.origin, '--node-cert', join(buyer.public, 'tls.pem'),
      '--key', buyer.key, '--peer=' + seller.id + '@' + seller.origin,
      '--peer-cert=' + seller.id + '=' + contactPath(buyer, seller, 'tls.pem'),
      '--cap', String(cap), '--prompt', prompt];
    const buyerOptions = ['--bid', 'Synthetic independent lab request', '--bid-max', String(cap)];
    const [firstSeller, firstBuyer] = await Promise.all([
      serve(seller, [buyer], ['--offer', '3']),
      serve(buyer, [bootstrap], [...buyerOptions, '--referrals']),
      serve(bootstrap, [seller], ['--referrals']),
    ]);
    const lead = await eventually(async () => {
      const rows = JSON.parse(await command(buyer, 'discover', '--node', buyer.origin,
        '--node-cert', join(buyer.public, 'tls.pem')));
      return rows.find(env => env.publicKey === seller.id);
    }, 'seller referral through optional bootstrap', 120);
    checkListing(lead, { peer: { id: seller.id, origin: seller.origin } });
    assert.deepEqual(await catalog(buyer), []);
    await rejected(buyer, buyArgs, /no live, trusted/); // A lead did not grant admission.

    const bootstrapProcess = bootstrap.children.at(-1);
    await stopNodes([bootstrapProcess]);
    assert.ok(bootstrapProcess.exitCode !== null || bootstrapProcess.signalCode !== null);
    const probeBootstrap = () => rejected(buyer, ['list', '--node', bootstrap.origin,
      '--node-cert', contactPath(buyer, bootstrap, 'tls.pem')], /ECONNREFUSED/);
    await probeBootstrap();
    await stopNodes([buyer.children.at(-1), seller.children.at(-1)]);
    assert.ok(clock() < expiresAt, 'public contact evidence expired before the fixture configuration step');
    // Explicit direct-peer fixture choice; no IDs/origins are taken from the
    // lead/card, and the bootstrap is absent from both new configurations.
    const [directSeller, directBuyer] = await Promise.all([
      serve(seller, [buyer], ['--offer', '3']), serve(buyer, [seller], buyerOptions),
    ]);
    assert.notEqual(directSeller.pid, firstSeller.pid); assert.notEqual(directBuyer.pid, firstBuyer.pid);
    assert.deepEqual(seller.configured, ['buyer']); assert.deepEqual(buyer.configured, ['seller']);
    for (const [local, remote, side] of [[buyer, seller, 'offer'], [seller, buyer, 'bid']]) {
      const ad = await eventually(async () => (await catalog(local)).find(env =>
        env.publicKey === remote.id && env.body.side === side), 'cold direct ' + side + ' discovery', 120);
      checkListing(ad, { peer: { id: remote.id, origin: remote.origin } });
    }
    const frames = (await command(buyer, ...buyArgs)).trim().split('\n').map(JSON.parse);
    const receipt = verify(frames.pop(), 'receipt', seller.id);
    assert.ok(frames.length > 0);
    const output = frames.map((env, seq) => {
      const chunk = verify(env, 'chunk', seller.id);
      assert.equal(chunk.seq, seq); assert.equal(chunk.requestHash, receipt.requestHash); return chunk.text;
    }).join('');
    assert.equal(output, 'mock: ' + prompt); assert.equal(receipt.seq, frames.length);
    assert.equal(receipt.outputHash, sha256(Buffer.from(output))); assert.equal(receipt.simulatedCharged, 3);
    assert.ok(receipt.simulatedCharged <= cap); assert.equal(receipt.settlement, 'local-simulation-only');
    await probeBootstrap(); assert.equal(bootstrap.children.length, 1);
    for (const role of roles) {
      assert.deepEqual(await keyInventory(role), role.originalKeys);
      assert.equal((await command(role, 'id', '--key', role.key)).trim(), role.id);
    }
    assert.equal(process.env.HOME, parentHome);
    return {
      status: 'passed', listenerAddress: '127.0.0.1',
      isolation: { separateHomes: roles.length, separateKeyDirectories: roles.length,
        uniquePrivateKeyFiles: 6, originalPrivateFileMetadataUnchanged: true, privateArtifactsCopied: 0,
        sharedOSUser: new Set(roles.map(role => role.uid)).size === 1, parentHomeUnchanged: true },
      publicExchange: { transfers: exchanges.length, files: exchanges.length * publicNames.length, types: publicNames },
      bootstrap: { referralObserved: true, referralGrantedAdmission: false, exited: true,
        connectionRefusedBeforeAndAfterTrade: true, restarted: false },
      direct: { coldRestartedPeers: 2, bootstrapConfigured: false, mutualDiscovery: true,
        sellerIdentityUnchanged: directSeller.id === firstSeller.id, buyerIdentityUnchanged: directBuyer.id === firstBuyer.id,
        verifiedChunks: frames.length, outputSHA256: receipt.outputHash, simulatedCharged: receipt.simulatedCharged,
        cap, settlement: receipt.settlement },
      limits: 'One host, one OS user, one supervisor and fixture trust. No distinct machines/operators, real cross-host proof or economic settlement.',
    };
  } finally {
    try { await stopNodes(roles.flatMap(role => role.children)); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
main().then(result => console.log(JSON.stringify({ ...result, cleanup: 'complete' }, null, 2)))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
