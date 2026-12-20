// SPDX-License-Identifier: Apache-2.0
// #174: session and subscription-pass buys over HTTP (--no-peer-transport routes aside), and their signed receipts can be reviewed as a paid job
// like any other buy (--review-with).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAttestation } from '../src/verification.mjs';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';

const connector = name => fileURLToPath(new URL('../examples/connectors/' + name, import.meta.url));

test('buy --session and buy --subscribe/--pass take --review-with (#174)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-review-metered-'));
  const children = [];
  try {
    const binds = await ports(4);
    const [buyer, timed, subscribed, reviewer] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = (await cli('keygen', '--out', file)).trim();
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(timed, '--offer', '2', '--per', 'second', '--step', '1', '--peer=' + buyer.peer, '--connector', connector('heartbeat.mjs')),
      serve(subscribed, '--offer', '5', '--per', 'period', '--period', '600', '--peer=' + buyer.peer, '--connector', connector('word-count.mjs')),
      serve(buyer, '--peer=' + timed.peer, '--peer=' + subscribed.peer, '--peer=' + reviewer.peer),
      serve(reviewer, '--review-service', '--offer', '1', '--peer=' + buyer.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 3, 'buyer view');
    const review = ['--review-with=' + reviewer.peer, '--review-cap', '1'];
    const buy = (...extra) => cli('buy', '--key', buyer.key, '--node', buyer.origin, ...extra)
      .then(out => out.trim().split('\n').map(line => JSON.parse(line)));
    const reviewed = (lines, seller) => {
      const attestation = lines.at(-1), reviewReceipt = lines.at(-2), receipt = lines.at(-3);
      assert.equal(receipt.kind, 'receipt');
      assert.equal(receipt.publicKey, seller.id);
      assert.equal(reviewReceipt.publicKey, reviewer.id);
      assert.equal(reviewReceipt.body.simulatedCharged, 1);
      return { receipt, attestation, verdict: checkAttestation({ verifier: reviewer.id, seller: seller.id, receipt, attestation }) };
    };

    // A session of 2 one-second steps, then a review of its metered receipt. Heartbeat dots are not a JSON object.
    const saved = join(dir, 'session-attestation.json');
    const session = reviewed(await buy('--peer=' + timed.peer, '--cap', '100', '--service', 'session/heartbeat-v1', '--input', '{}',
      '--session', '--max-steps', '2', ...review, '--attestation-out', saved), timed);
    assert.deepEqual(session.receipt.body.usage, { per: 'second', quantity: 2 });
    assert.equal(session.verdict.passes, false);
    assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')), session.attestation);

    // The paid subscription job and a later zero-cap job on its pass are both reviewed.
    const passFile = join(dir, 'pass.json');
    const word = ['--peer=' + subscribed.peer, '--service', 'text/word-count-v1', '--input', '{"text":"one two"}'];
    const first = reviewed(await buy(...word, '--cap', '10', '--subscribe', '--pass-out', passFile, ...review), subscribed);
    assert.equal(first.receipt.body.simulatedCharged, 5);
    assert.equal(first.verdict.passes, true);
    const onPass = reviewed(await buy(...word, '--cap', '0', '--pass', passFile, ...review), subscribed);
    assert.equal(onPass.receipt.body.simulatedCharged, 0);
    assert.equal(onPass.verdict.passes, true);

    // Sealed grants still cannot be reviewed, and sessions still refuse --grant-out.
    await assert.rejects(buy('--peer=' + timed.peer, '--cap', '9', '--service', 'session/heartbeat-v1', '--input', '{}',
      '--session', '--max-steps', '1', '--grant-out', join(dir, 'grant.json')), /--session cannot go with --grant-out/);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});
