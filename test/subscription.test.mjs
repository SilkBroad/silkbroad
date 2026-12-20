// SPDX-License-Identifier: Apache-2.0
// Subscriptions (#105): one paid job on a per-period offer returns a signed access pass; later jobs present the
// pass instead of paying, sign a zero cap and are billed nothing, until the pass expires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPass, issuePass, passHeader, readPassHeader } from '../src/passes.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { clock, loadKey, parsePeer, publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';

const example = fileURLToPath(new URL('../examples/connectors/word-count.mjs', import.meta.url));
const SERVICE = 'text/word-count-v1';
const ed = () => generateKeyPairSync('ed25519').privateKey;

test('a pass is bound to its seller, buyer, service and lifetime', () => {
  const seller = ed(), buyer = ed(), now = clock();
  const pass = issuePass(seller, { requestHash: 'a'.repeat(64), buyer: publicID(buyer), service: SERVICE, period: 60, now });
  const ok = { seller: publicID(seller), buyer: publicID(buyer), service: SERVICE, now };
  assert.equal(checkPass(readPassHeader(passHeader(pass)), ok).expiresAt, now + 60);
  assert.throws(() => checkPass(pass, { ...ok, seller: publicID(buyer) }), /signer/);
  assert.throws(() => checkPass(pass, { ...ok, buyer: publicID(seller) }), /another buyer/);
  assert.throws(() => checkPass(pass, { ...ok, service: 'text/other-v1' }), /another service/);
  assert.throws(() => checkPass(pass, { ...ok, now: now + 60 }), /expired/);
  assert.throws(() => checkPass({ ...pass, body: { ...pass.body, expiresAt: now + 600 } }, ok), /signature/);
  assert.throws(() => readPassHeader('not a pass!'), /pass header/);
});

test('buy --subscribe, then jobs on the pass, then refusal after expiry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-subscription-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyerKey = join(dir, 'buyer.key'), sellerKey = join(dir, 'seller.key'), passFile = join(dir, 'pass.json');
  const [sellerID, buyerID, [sellerAddr, buyerAddr]] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), ports(2)]);
  const origin = 'http://' + sellerAddr, buyerOrigin = 'http://' + buyerAddr;
  const peer = sellerID.trim() + '@' + origin;
  await start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '5', '--per', 'period', '--period', '4',
    '--peer', buyerID.trim() + '@' + buyerOrigin, '--connector', example);
  await start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer', peer);
  await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length, 'buyer view');
  const buy = (...extra) => cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer', peer, '--service', SERVICE,
    '--input', '{"text":"one two three"}', ...extra).then(out => out.trim().split('\n').map(line => JSON.parse(line)));

  // A plain buy does not take a subscription offer by accident.
  await assert.rejects(buy('--cap', '10'), /no live, trusted/);
  // The subscription costs its price once, and the buyer saves the pass.
  const paid = await buy('--cap', '10', '--subscribe', '--pass-out', passFile);
  const saved = paid.find(line => line.status === 'pass-saved');
  assert.ok(saved, 'pass saved');
  const receipt = paid.at(-1);
  assert.equal(receipt.kind, 'receipt');
  assert.deepEqual(receipt.body.usage, { per: 'period', quantity: 1 });
  assert.equal(receipt.body.simulatedCharged, 5);
  const pass = JSON.parse(await readFile(passFile, 'utf8'));
  assert.equal(pass.kind, 'pass');
  assert.equal(pass.publicKey, sellerID.trim());
  assert.equal(pass.body.buyer, buyerID.trim());
  assert.equal(pass.body.expiresAt - pass.body.issuedAt, 4);

  // Three more jobs on the pass: zero cap, billed nothing.
  for (let i = 0; i < 3; i++) {
    const lines = await buy('--cap', '0', '--pass', passFile);
    assert.equal(JSON.parse(lines[0].body.text).words, 3);
    const r = lines.at(-1);
    assert.deepEqual(r.body.usage, { per: 'period', quantity: 0 });
    assert.equal(r.body.simulatedCharged, 0);
  }

  // After the period the pass is refused, by the buyer's own check and by the seller.
  await new Promise(resolve => setTimeout(resolve, Math.max(0, pass.body.expiresAt * 1000 - Date.now()) + 1100));
  await assert.rejects(buy('--cap', '0', '--pass', passFile), /expired pass/);
  const [offer] = await getJSON(origin, LISTINGS);
  const job = makeJob(offer, loadKey(buyerKey), 0, { text: 'late' });
  await assert.rejects(requestJob(parsePeer(peer), offer, job, undefined, undefined, undefined, undefined, pass), /402.*invalid_pass/);
});

test('serve --pass-jobs N: a pass covers N jobs, then 429 pass_exhausted; a new pass starts over', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-pass-jobs-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyerKey = join(dir, 'buyer.key'), sellerKey = join(dir, 'seller.key');
  const [sellerID, buyerID, [sellerAddr, buyerAddr]] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), ports(2)]);
  const origin = 'http://' + sellerAddr, buyerOrigin = 'http://' + buyerAddr;
  const peer = sellerID.trim() + '@' + origin;
  await assert.rejects(cli('serve', '--key', sellerKey, '--offer', '5', '--pass-jobs', '2', '--connector', example), /--pass-jobs N/);
  await start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '5', '--per', 'period', '--period', '600',
    '--pass-jobs', '2', '--peer', buyerID.trim() + '@' + buyerOrigin, '--connector', example);
  await start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer', peer);
  await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length, 'buyer view');
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.details.passJobs, 2);
  const buy = (...extra) => cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer', peer, '--service', SERVICE,
    '--input', '{"text":"a b"}', ...extra).then(out => out.trim().split('\n').map(line => JSON.parse(line)));

  const first = join(dir, 'pass-1.json'), second = join(dir, 'pass-2.json');
  await buy('--cap', '10', '--subscribe', '--pass-out', first);
  for (let i = 0; i < 2; i++) assert.equal((await buy('--cap', '0', '--pass', first)).at(-1).body.simulatedCharged, 0);
  await assert.rejects(buy('--cap', '0', '--pass', first), /pass_exhausted: this pass already covered its 2 jobs; buy a new one with --subscribe/);
  // Refused jobs do not count, and the cap is per pass: a new pass covers two more jobs.
  await buy('--cap', '10', '--subscribe', '--pass-out', second);
  for (let i = 0; i < 2; i++) assert.equal((await buy('--cap', '0', '--pass', second)).at(-1).body.usage.quantity, 0);
  await assert.rejects(buy('--cap', '0', '--pass', second), /pass_exhausted/);
  // The raw seller answer is 429 pass_exhausted.
  const pass = JSON.parse(await readFile(first, 'utf8'));
  const job = makeJob(offer, loadKey(buyerKey), 0, { text: 'again' });
  await assert.rejects(requestJob(parsePeer(peer), offer, job, undefined, undefined, undefined, undefined, pass), /429.*pass_exhausted/);
});
