import test from 'node:test';
import assert from 'node:assert/strict';
import { cli, cliInput, eventually, withNodes } from '../support/local-demo.mjs';
import { makeJob } from '../src/buyer.mjs';
import { DIGEST_SERVICE } from '../src/digest-service.mjs';
import { loadKey, sign, verify } from '../src/protocol.mjs';
import { exchange, JOBS, readJSON } from '../src/transport.mjs';

test('independent peers buy and sell a non-inference service over the same wire and reject inference-shaped requests', async () => {
  await withNodes(async n => {
    const [offer] = await eventually(async () => {
      const rows = JSON.parse(await cli('list', '--node', n.buyerOrigin));
      return rows.length && rows;
    }, 'digest service listing');
    assert.equal(verify(offer, 'listing', n.sellerID).service, DIGEST_SERVICE);
    const [bid] = await eventually(async () => {
      const rows = JSON.parse(await cli('list', '--node', n.sellerOrigin));
      return rows.length && rows;
    }, 'digest service bid');
    assert.equal(verify(bid, 'listing', n.buyerID).service, DIGEST_SERVICE);
    assert.equal(bid.body.details.algorithm, 'sha256');
    const args = ['--node', n.buyerOrigin, '--key', n.buyerKey, '--peer=' + n.sellerPeer];
    const frames = (await cliInput('abc', 'digest', ...args, '--cap', '3', '--text-stdin')).split('\n').map(JSON.parse);
    assert.equal(verify(frames.pop(), 'receipt', n.sellerID).simulatedCharged, 3);
    assert.equal(frames.map(f => verify(f, 'chunk', n.sellerID).text).join(''),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await assert.rejects(cli('digest', ...args, '--cap', '2', '--text', 'abc'), /no live, trusted text\/sha256-v1/);
    await assert.rejects(cli('buy', ...args, '--cap', '3', '--prompt', 'abc'), /no live, trusted mock/);

    const key = loadKey(n.buyerKey);
    const invalidInput = makeJob(offer, key, 3, { prompt: 'not text input' });
    const wrongService = sign('job', { ...invalidInput.body, service: 'inference/mock-v1' }, key);
    const extraField = makeJob(offer, key, 3, { text: 'valid', prompt: 'invalid extra field' });
    for (const [job, status, error] of [
      [invalidInput, 400, 'invalid_service_input'],
      [wrongService, 404, 'unknown_offer_or_service'],
      [extraField, 400, 'invalid_service_input'],
    ]) {
      const response = await exchange(n.sellerOrigin, JOBS, { method: 'POST', payload: job });
      assert.equal(response.statusCode, status);
      assert.deepEqual(await readJSON(response), { error });
    }
  }, { sellerArgs: ['--digest-service'], buyerArgs: ['--bid-service', DIGEST_SERVICE] });
});
