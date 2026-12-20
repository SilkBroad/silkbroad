import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { checkListing, clock, loadKey, parsePeer, sign, verify } from '../src/protocol.mjs';
import { JOBS, exchange, readJSON } from '../src/transport.mjs';

test('M0: independently keyed CLI processes discover both signed listing types', async () => {
  await withNodes(async n => {
    assert.notEqual(n.sellerID, n.buyerID);
    const from = async (origin, target) => JSON.parse(await cli('list', '--node', origin))
      .find(ad => ad.publicKey === target);
    const offer = await eventually(() => from(n.buyerOrigin, n.sellerID), 'seller advertisement');
    const bid = await eventually(() => from(n.sellerOrigin, n.buyerID), 'buyer advertisement');
    assert.equal(checkListing(offer, { peer: parsePeer(n.sellerPeer) }).side, 'offer');
    assert.equal(checkListing(bid, { peer: parsePeer(n.buyerPeer) }).details.requirements,
      'A custom summarizer with JSON output');
  });
});

test('M1: CLI buy discovers a pinned seller and receives chunks followed by a signed fake receipt', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const result = (await cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
      '--cap', '4', '--prompt', 'Hello SilkBroad 🦙')).split('\n').map(JSON.parse);
    const receipt = result.pop();
    assert.ok(result.length > 1);
    assert.equal(result.map(e => verify(e, 'chunk', n.sellerID).text).join(''), 'mock: Hello SilkBroad 🦙');
    assert.equal(verify(receipt, 'receipt', n.sellerID).simulatedCharged, 3);
    assert.equal(receipt.body.settlement, 'local-simulation-only');
    await assert.rejects(cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
      '--cap', '2', '--prompt', 'Not this time'), /no live, trusted mock offer within the spend cap/);
  });
});

test('seller refuses stale, unauthenticated, wrong binding, excess cap, and duplicate jobs', async () => {
  await withNodes(async n => {
    const [offer] = await eventually(async () => {
      const rows = JSON.parse(await cli('list', '--node', n.buyerOrigin));
      return rows.length && rows;
    }, 'live offer');
    const peer = parsePeer(n.sellerPeer);
    const key = loadKey(n.buyerKey);
    const unknown = generateKeyPairSync('ed25519').privateKey;
    const params = { prompt: 'A deterministic mock result' };
    const valid = makeJob(offer, key, 3, params);
    const checkError = async (job, status, error) => {
      const res = await exchange(n.sellerOrigin, JOBS, { method: 'POST', payload: job });
      assert.equal(res.statusCode, status);
      assert.deepEqual(await readJSON(res), { error });
    };
    await checkError({ ...valid, body: { ...valid.body, maxCredits: 4 } }, 400, 'invalid_job');
    await checkError(makeJob(offer, key, 3, params, { now: clock() - 60 }), 400, 'invalid_job');
    await checkError(makeJob(offer, unknown, 3, params), 403, 'unknown_buyer');
    await checkError(makeJob(offer, key, 2, params), 400, 'price_above_cap');
    await checkError(sign('job', { ...valid.body, offerId: 'a'.repeat(64) }, key), 404, 'unknown_offer_or_service');
    await checkError(sign('job', { ...valid.body, seller: n.buyerID }, key), 400, 'invalid_job');
    const first = await exchange(n.sellerOrigin, JOBS, { method: 'POST', payload: valid });
    assert.equal(first.statusCode, 200);
    await checkError(valid, 409, 'replay');
    let streamed = '';
    for await (const chunks of first) streamed += chunks.toString();
    assert.ok(streamed.includes('"kind":"receipt"'));
    await checkError(valid, 409, 'replay');

    const disconnect = makeJob(offer, key, 4, { prompt: 'x'.repeat(240) });
    const streaming = await exchange(n.sellerOrigin, JOBS, { method: 'POST', payload: disconnect });
    assert.equal(streaming.statusCode, 200);
    for await (const bytes of streaming) {
      assert.match(bytes.toString(), /"kind":"chunk"/);
      assert.doesNotMatch(bytes.toString(), /"kind":"receipt"/);
      break;
    }
    await checkError(disconnect, 409, 'replay');
    const retried = await requestJob(peer, offer, makeJob(offer, key, 3, params));
    assert.equal(retried.output, 'mock: ' + params.prompt);
  });
});
