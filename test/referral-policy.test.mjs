// The HTTP referral and report relay follows the node's relay/accept policy (#114).
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { eventually } from '../support/local-demo.mjs';
import { createReport } from '../src/moderation.mjs';
import { startNode } from '../src/node.mjs';
import { publicID } from '../src/protocol.mjs';
import { LOCAL_REFERRALS, LOCAL_REPORTS, REFERRALS } from '../src/transport.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
const get = (node, path) => fetch(node.origin + path).then(r => r.json());

test('referral relay shares only relayed signers and keeps only accepted ones', async () => {
  const [trustedKey, unknownKey, middleKey, buyerKey, reporterKey] = [key(), key(), key(), key(), key()];
  const trusted = publicID(trustedKey);
  const report = createReport(reporterKey, { subjectType: 'peer', subject: publicID(unknownKey), reason: 'fraud' });
  const nodes = [];
  try {
    const sellerA = await startNode({ key: trustedKey, listen: '127.0.0.1:0', price: 3, peers: [] });
    const sellerB = await startNode({ key: unknownKey, listen: '127.0.0.1:0', price: 2, peers: [] });
    nodes.push(sellerA, sellerB);
    const middle = await startNode({ key: middleKey, listen: '127.0.0.1:0', referrals: true, shareReports: [report],
      peers: [{ id: trusted, origin: sellerA.origin }, { id: publicID(unknownKey), origin: sellerB.origin }] });
    nodes.push(middle);
    await eventually(async () => (await get(middle, REFERRALS)).length === 2, 'middle sees both sellers');

    // --relay trusted: only the trusted seller is shared onward.
    const policy = (relay, keep) => ({ relays: k => relay.has(k), keeps: k => keep.has(k) });
    middle.attachPolicy(policy(new Set([trusted]), new Set([trusted, publicID(unknownKey)])));
    assert.deepEqual((await get(middle, REFERRALS)).map(r => r.publicKey), [trusted]);
    assert.throws(() => middle.attachPolicy({ relays: () => true }), /policy needs/);

    // Default policy keeps everything; an accept-trusted buyer keeps neither unknown leads nor unknown reporters.
    const open = await startNode({ key: key(), listen: '127.0.0.1:0', referrals: true, peers: [{ id: publicID(middleKey), origin: middle.origin }] });
    const strict = await startNode({ key: buyerKey, listen: '127.0.0.1:0', referrals: true, peers: [{ id: publicID(middleKey), origin: middle.origin }],
      policy: policy(new Set(), new Set()) });
    nodes.push(open, strict);
    middle.attachPolicy(policy(new Set([trusted, publicID(unknownKey)]), new Set([trusted, publicID(unknownKey)])));
    await eventually(async () => (await get(open, LOCAL_REFERRALS)).length === 2 && (await get(open, LOCAL_REPORTS)).length === 1, 'open node keeps all', 200);
    assert.deepEqual(await get(strict, LOCAL_REFERRALS), []);
    assert.deepEqual(await get(strict, LOCAL_REPORTS), []);
    strict.attachPolicy(policy(new Set(), new Set([trusted])));
    await eventually(async () => {
      const rows = await get(strict, LOCAL_REFERRALS);
      return rows.length === 1 && rows[0].publicKey === trusted;
    }, 'strict node keeps the trusted lead only', 200);
    assert.deepEqual(await get(strict, LOCAL_REPORTS), [], 'unknown reporter still not kept');
  } finally { await Promise.all(nodes.map(n => n.stop())); }
});
