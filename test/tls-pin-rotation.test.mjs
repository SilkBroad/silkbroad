import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmod, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { checkListing, envelopeID, sha256, verify } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';

const run = promisify(execFile);
async function certificate(dir, name) {
  const cert = join(dir, name + '.pem'), key = join(dir, name + '.key');
  // All leaves have the same subject/SAN. Rejection must depend on the pin,
  // not an incidental hostname mismatch. OpenSSL is required, never skipped.
  await run('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-days', '1',
    '-subj', '/CN=SilkBroad rotation test', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', cert], { timeout: 5000 });
  await chmod(key, 0o600);
  return { cert, key, fingerprint: new X509Certificate(await readFile(cert)).fingerprint256 };
}

async function refuses(args, pattern) {
  await assert.rejects(cli(...args), error => {
    assert.equal(error.code, 1, 'normal CLI rejection, not a timeout or signal');
    assert.match(error.stderr, pattern);
    assert.equal(error.stdout.trim(), '', 'no chunks or receipt on rejection');
    return true;
  });
}

test('CLI TLS rotation preserves the seller identity and requires explicitly installed fresh pins for discovery and trading',
  { timeout: 45000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'silkbroad-tls-rotation-'));
    const sellers = [], buyers = [];
    try {
      const [sellerBind, buyerBind] = await ports(2);
      const [oldTLS, newTLS, wrongTLS, buyerTLS] = await Promise.all(
        ['seller-old', 'seller-new', 'unrelated', 'buyer'].map(name => certificate(dir, name)));
      assert.equal(new Set([oldTLS, newTLS, wrongTLS, buyerTLS].map(x => x.fingerprint)).size, 4);
      const sellerKey = join(dir, 'seller-application.key'), buyerKey = join(dir, 'buyer-application.key');
      const [seller, buyer] = await Promise.all([sellerKey, buyerKey].map(path => cli('keygen', '--out', path)));
      assert.notEqual(seller, buyer, 'independently keyed application peers');
      const S = 'https://' + sellerBind, B = 'https://' + buyerBind;
      const sellerPeer = seller + '@' + S, buyerPeer = buyer + '@' + B;
      const installedPin = join(dir, 'installed-seller.pem');
      await copyFile(oldTLS.cert, installedPin);
      const pin = file => '--peer-cert=' + seller + '=' + file;
      const sellerStart = (tls, price) => start(sellers, '--bind', sellerBind, '--key', sellerKey,
        '--offer', String(price), '--tls-cert', tls.cert, '--tls-key', tls.key,
        '--peer=' + buyerPeer, '--peer-cert=' + buyer + '=' + buyerTLS.cert);
      const buyerStart = () => start(buyers, '--bind', buyerBind, '--key', buyerKey,
        '--bid', 'Synthetic TLS rotation request', '--bid-max', '4',
        '--tls-cert', buyerTLS.cert, '--tls-key', buyerTLS.key, '--peer=' + sellerPeer, pin(installedPin));
      const catalog = async () => JSON.parse(await cli('list', '--node', B, '--node-cert', buyerTLS.cert));
      const trade = ['buy', '--node', B, '--node-cert', buyerTLS.cert, '--key', buyerKey,
        '--peer=' + sellerPeer, '--cap', '4', '--prompt', 'Synthetic rotation greeting'];
      const offerInView = rows => rows.find(env => env.publicKey === seller && env.body.side === 'offer');
      async function successfulTrade(file, price) {
        const frames = (await cli(...trade, pin(file))).split('\n').map(JSON.parse);
        const receipt = verify(frames.pop(), 'receipt', seller);
        assert.ok(frames.length > 0);
        const output = frames.map((env, seq) => {
          const chunk = verify(env, 'chunk', seller);
          assert.equal(chunk.seq, seq);
          assert.equal(chunk.requestHash, receipt.requestHash);
          return chunk.text;
        }).join('');
        assert.equal(output, 'mock: Synthetic rotation greeting');
        assert.equal(receipt.seq, frames.length);
        assert.equal(receipt.outputHash, sha256(Buffer.from(output)));
        assert.equal(receipt.simulatedCharged, price);
        assert.equal(receipt.settlement, 'local-simulation-only');
      }

      const [initialSeller, initialBuyer] = await Promise.all([sellerStart(oldTLS, 3), buyerStart()]);
      assert.equal(initialSeller.id, seller);
      assert.equal(initialBuyer.id, buyer);
      const oldOffer = await eventually(async () => offerInView(await catalog()), 'initial pinned discovery');
      checkListing(oldOffer, { peer: { id: seller, origin: S } });
      await eventually(async () => JSON.parse(await cli('list', '--node', S, '--node-cert', oldTLS.cert))
        .some(env => env.publicKey === buyer && env.body.side === 'bid'), 'seller sees buyer bid');
      await successfulTrade(oldTLS.cert, 3);
      t.diagnostic('Original certificate: mutual discovery and signed mock trade passed.');

      await stopNodes([sellers.at(-1)]);
      // Change only a simulated price as a deterministic freshness marker;
      // second-resolution timestamps alone can produce identical restart ads.
      const rotated = await sellerStart(newTLS, 2);
      assert.equal(rotated.id, seller, 'application identity survives TLS rotation');
      assert.equal(rotated.origin, initialSeller.origin, 'same loopback endpoint');
      assert.equal(await cli('id', '--key', sellerKey), seller);
      const liveOffer = (await getJSON(S, LISTINGS, undefined, undefined, await readFile(newTLS.cert)))
        .find(env => env.body.side === 'offer');
      checkListing(liveOffer, { peer: { id: seller, origin: S } });
      assert.equal(liveOffer.body.terms.price, 2);
      assert.notEqual(envelopeID(liveOffer), envelopeID(oldOffer));
      assert.equal(envelopeID(offerInView(await catalog())), envelopeID(oldOffer),
        'old pin leaves the unexpired cached offer visible');

      for (const bad of [oldTLS.cert, wrongTLS.cert]) {
        await refuses(['list', '--node', S, '--node-cert', bad], /certificate/i);
        await refuses([...trade, pin(bad)], /certificate/i);
      }
      // A fresh per-trade pin alone cannot repair a stale discovery offer.
      await refuses([...trade, pin(newTLS.cert)], /unknown_offer_or_service/);
      t.diagnostic('Rotated certificate: stale and unrelated pins rejected with empty stdout; cached listing did not authorize recovery.');

      await stopNodes([buyers.at(-1)]);
      await buyerStart(); // still configured with the stale pin, now with no cache
      assert.equal(offerInView(await catalog()), undefined);
      await refuses([...trade, pin(newTLS.cert)], /no live, trusted/);

      // Simulates an explicit, out-of-band verified installation. The test has
      // the generated new certificate; a remote operator must authenticate it.
      await copyFile(newTLS.cert, installedPin);
      assert.equal(new X509Certificate(await readFile(installedPin)).fingerprint256, newTLS.fingerprint);
      // Observe several 250 ms polling windows: replacing the file is not a
      // hot reload of the running node's already-loaded certificate bytes.
      await sleep(800);
      assert.equal(offerInView(await catalog()), undefined);
      await refuses([...trade, pin(installedPin)], /no live, trusted/);

      await stopNodes([buyers.at(-1)]);
      const recoveredBuyer = await buyerStart();
      assert.equal(recoveredBuyer.id, buyer);
      const freshOffer = await eventually(async () => {
        const env = offerInView(await catalog());
        return env?.body.terms.price === 2 && env;
      }, 'fresh discovery after explicitly reloading the installed certificate');
      checkListing(freshOffer, { peer: { id: seller, origin: S } });
      assert.equal(envelopeID(freshOffer), envelopeID(liveOffer));
      await successfulTrade(installedPin, 2);
      for (const bad of [oldTLS.cert, wrongTLS.cert]) await refuses([...trade, pin(bad)], /certificate/i);
      t.diagnostic('Verified replacement installed and buyer restarted: fresh discovery and signed trade recovered under the same seller key; stale/wrong pins still rejected.');
    } finally {
      try { await stopNodes([...sellers, ...buyers]); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  });
