// Trust lists a node holds (own --share-trust-list ones and gossiped ones) reach clients via --node-trust-lists (#62).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, eventually } from '../support/local-demo.mjs';
import { createReport, createTrustList } from '../src/moderation.mjs';
import { startNode } from '../src/node.mjs';
import { encode, publicID } from '../src/protocol.mjs';
import { LOCAL_TRUST_LISTS } from '../src/transport.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;

test('node serves own and gossiped trust lists, filtered by curator, and list --node-trust-lists uses them', async () => {
  const [sellerKey, buyerKey, curator, other, reporter] = [key(), key(), key(), key(), key()];
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-trust-'));
  const own = createTrustList(curator, [publicID(reporter)]);
  const gossiped = createTrustList(other, [publicID(key())]);
  const expired = createTrustList(key(), [publicID(key())], 1000, 60);
  await assert.rejects(startNode({ key: buyerKey, listen: '127.0.0.1:0', peers: [], shareTrustLists: [own] }),
    /requires report gossip/);
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, peers: [] });
  const buyer = await startNode({ key: buyerKey, listen: '127.0.0.1:0', demand: 'buyer', bidMax: 5,
    peers: [{ id: publicID(sellerKey), origin: seller.origin }], reportGossip: true, shareTrustLists: [own] });
  try {
    buyer.attachTrustLists(() => [gossiped, expired, own]);
    assert.deepEqual(buyer.sharedTrustLists(), [own]);
    const all = await fetch(buyer.origin + LOCAL_TRUST_LISTS).then(r => r.json());
    assert.deepEqual(all, [own, gossiped], 'one copy each, expired dropped');
    const mine = await fetch(buyer.origin + LOCAL_TRUST_LISTS + '?curator=' + publicID(other)).then(r => r.json());
    assert.deepEqual(mine, [gossiped]);

    const reportFile = join(dir, 'report.json');
    await writeFile(reportFile, encode(createReport(reporter, { subjectType: 'peer', subject: publicID(sellerKey), reason: 'fraud' })) + '\n');
    const list = ['list', '--node', buyer.origin, '--report', reportFile, '--hide-reported'];
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 1, 'buyer view');
    // The curator is named but its list is not passed: the reporter is not trusted.
    assert.equal(JSON.parse(await cli(...list, '--trust-curator=' + publicID(curator))).length, 1);
    // Fetched from the node, the curator's list makes the reporter count.
    assert.deepEqual(JSON.parse(await cli(...list, '--node-trust-lists', '--trust-curator=' + publicID(curator))), []);
    // Another curator's list from the same node does not name the reporter.
    assert.equal(JSON.parse(await cli(...list, '--node-trust-lists', '--trust-curator=' + publicID(other))).length, 1);
    await assert.rejects(cli(...list, '--node-trust-lists'), /--node-trust-lists needs --trust-curator/);
  } finally {
    await buyer.stop(); await seller.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
