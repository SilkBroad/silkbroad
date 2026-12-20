// SPDX-License-Identifier: Apache-2.0
// Side delivery (#103): the job returns an access grant sealed to the buyer's one-time key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConnector, toAdapter } from '../src/connectors.mjs';
import { grantKeyPair, openGrant, sealGrant } from '../src/grants.mjs';
import { publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';

const example = fileURLToPath(new URL('../examples/connectors/kubeconfig-grant.mjs', import.meta.url));
const soon = () => Math.floor(Date.now() / 1000) + 60;

test('a sealed grant opens only with the buyer key and refuses tampering', () => {
  const buyer = grantKeyPair(), other = grantKeyPair();
  const grant = { kind: 'api-key', expiresAt: soon(), endpoint: 'https://api.example.invalid', key: 'sk-test' };
  const box = sealGrant(grant, buyer.publicKey);
  assert.doesNotMatch(JSON.stringify(box), /sk-test/);
  assert.deepEqual(openGrant(box, buyer.privateKey), grant);
  assert.throws(() => openGrant(box, other.privateKey), /does not open/);
  const flipped = Buffer.from(box.sealed, 'base64url'); flipped[0] ^= 1;
  assert.throws(() => openGrant({ ...box, sealed: flipped.toString('base64url') }, buyer.privateKey), /does not open/);
  assert.throws(() => openGrant(box, buyer.privateKey, grant.expiresAt), /expiresAt/);
  assert.throws(() => sealGrant({ kind: 'x', expiresAt: 1 }, buyer.publicKey), /expiresAt/);
  assert.throws(() => sealGrant({ ...grant, blob: 'x'.repeat(3000) }, buyer.publicKey), /grant over/);
  assert.throws(() => sealGrant(grant, 'short'), /grantKey/);
});

test('side connectors advertise delivery and never see the buyer key', async () => {
  let seen;
  const adapter = toAdapter(checkConnector({
    service: 'access/demo-v1', delivery: 'side', validate(input) { seen = input; },
    async *run() { yield JSON.stringify({ kind: 'demo', expiresAt: soon(), secret: 'secret-value-xyz' }); },
  }));
  assert.equal(adapter.details.delivery, 'side');
  const buyer = grantKeyPair();
  adapter.validate({ grantKey: buyer.publicKey, a: 1 });
  assert.deepEqual(seen, { a: 1 });
  assert.throws(() => adapter.validate({ a: 1 }), /grantKey/);
  const pieces = [];
  for await (const p of adapter.stream({ grantKey: buyer.publicKey }, AbortSignal.timeout(1000))) pieces.push(p);
  assert.ok(pieces.every(p => p.length <= 256));
  assert.doesNotMatch(pieces.join(''), /secret-value-xyz/);
  assert.equal(openGrant(JSON.parse(pieces.join('')), buyer.privateKey).secret, 'secret-value-xyz');
  assert.throws(() => checkConnector({ service: 'access/demo-v1', details: { delivery: 'side' }, validate() {}, async *run() {} }), /delivery/);
});

test('buy --grant-out gets a sealed kubeconfig from serve --connector end to end', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-side-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyerKey = join(dir, 'buyer.key'), sellerKey = join(dir, 'seller.key'), grantFile = join(dir, 'grant.json');
  const [sellerID, buyerID, addr] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), ports(2)]);
  const [sellerAddr, buyerAddr] = addr;
  const origin = 'http://' + sellerAddr, buyerOrigin = 'http://' + buyerAddr;
  const peer = sellerID.trim() + '@' + origin;
  await start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '5', '--peer', buyerID.trim() + '@' + buyerOrigin, '--connector', example);
  await start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer', peer);
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'access/kubeconfig-v1');
  assert.equal(offer.body.details.delivery, 'side');
  await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length, 'buyer view');
  const out = await cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer', peer, '--cap', '5',
    '--service', 'access/kubeconfig-v1', '--input', '{"namespace":"demo"}', '--grant-out', grantFile);
  const lines = out.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines[0].status, 'grant-saved');
  assert.equal(lines[0].kind, 'kubeconfig');
  assert.equal(lines.at(-1).kind, 'receipt');
  const grant = JSON.parse(await readFile(grantFile, 'utf8'));
  assert.equal(grant.namespace, 'demo');
  const token = grant.kubeconfig.match(/token: (\S+)/)[1];
  assert.doesNotMatch(out, new RegExp(token));
  assert.doesNotMatch(children[0].output(), new RegExp(token));
  assert.equal((await stat(grantFile)).mode & 0o777, 0o600);
  // Without --grant-out the buyer does not take a side-delivery offer by accident.
  await assert.rejects(cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer', peer, '--cap', '5',
    '--service', 'access/kubeconfig-v1', '--input', '{"namespace":"demo"}'), /no live, trusted/);
});
