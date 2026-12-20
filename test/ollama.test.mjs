import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeJob } from '../src/buyer.mjs';
import { checkListing, loadKey, parsePeer, verify } from '../src/protocol.mjs';
import { exchange, JOBS } from '../src/transport.mjs';
import { cli, cliInput, eventually, withNodes } from '../support/local-demo.mjs';

const fixture = fileURLToPath(new URL('../support/fake-ollama.mjs', import.meta.url));
// The node has no built-in Ollama adapter (#246): a stand-in for @silkbroad/connector-ollama talks to the fake daemon.
const connector = fileURLToPath(new URL('../support/fake-ollama-connector.mjs', import.meta.url));
const service = 'inference/ollama-v1';
const model = 'fixture:unit';

test('optional Ollama CLI trades through loopback, validates model/limits, and aborts upstream', async t => {
  const process_ = spawn(process.execPath, [fixture], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (process_.exitCode !== null || process_.signalCode !== null) return;
    const closed = once(process_, 'close');
    process_.kill('SIGTERM');
    await closed;
  });
  const events = [];
  const lines = createInterface({ input: process_.stdout });
  lines.on('line', raw => events.push(JSON.parse(raw)));
  const { port } = await eventually(() => events.find(e => e.event === 'ready'), 'fake Ollama startup');
  await withNodes(async n => {
    const sellerPeer = parsePeer(n.sellerPeer);
    const bid = await eventually(async () =>
      JSON.parse(await cli('list', '--node', n.sellerOrigin)).find(ad => ad.body.side === 'bid'), 'Ollama bid');
    assert.equal(bid.body.service, service);
    assert.equal(bid.body.details.model, model);
    const offer = await eventually(async () =>
      JSON.parse(await cli('list', '--node', n.buyerOrigin)).find(ad => ad.body.side === 'offer'), 'Ollama offer');
    const verified = checkListing(offer, { peer: sellerPeer });
    assert.equal(verified.service, service);
    assert.equal(verified.details.model, model);
    assert.equal(verified.details.execution, 'ollama-loopback');
    assert.match(verified.details.offerNonce, /^[0-9a-f]{32}$/);
    assert.deepEqual(Object.keys(verified.details).sort(), ['execution', 'model', 'offerNonce']);
    const buyerArgs = ['buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer, '--cap', '4'];
    const select = ['--service', service, '--model', model];
    await assert.rejects(cli(...buyerArgs, '--prompt', 'no provider'), /no live, trusted mock offer/);
    // '-' is valid in the first position of a base64url public ID.
    const dashPeer = '-' + 'A'.repeat(42) + '@' + n.sellerOrigin;
    await assert.rejects(cli(...buyerArgs, '--peer=' + dashPeer, '--service', service, '--model', 'fixture:other',
      '--prompt', 'no provider'), /no live, trusted Ollama offer/);
    await assert.rejects(cli(...buyerArgs, '--service', service, '--model', 'fixture:other', '--prompt', 'no provider'),
      /no live, trusted Ollama offer/);
    await assert.rejects(cli(...buyerArgs, '--service', service, '--model', 'fixture:8b-cloud', '--prompt', 'no provider'),
      /local Ollama model/);
    await assert.rejects(cli('serve', '--key', n.sellerKey, '--offer', '3', '--ollama-model', model,
      '--ollama-port', 'http://127.0.0.1:' + port), /must be numeric/);
    await assert.rejects(cliInput('x'.repeat(513), ...buyerArgs, ...select, '--prompt-stdin'), /no live, trusted Ollama offer/); // over the offer's 512-byte prompt limit
    assert.equal(events.filter(e => e.event === 'generate').length, 0);

    const result = (await cliInput('fixture prompt 🦙', ...buyerArgs, ...select, '--prompt-stdin')).split('\n').map(JSON.parse);
    const receipt = verify(result.pop(), 'receipt', n.sellerID);
    assert.deepEqual(result.map(f => verify(f, 'chunk', n.sellerID).text), ['local 🦙 ', 'reply']);
    assert.equal(receipt.simulatedCharged, 3);

    for (const prompt of ['provider error', 'redirect', 'wrong model', 'large result', 'truncated']) {
      await assert.rejects(cli(...buyerArgs, ...select, '--prompt', prompt), error => {
        assert.doesNotMatch(error.stderr, /fixture-private-do-not-forward/);
        assert.doesNotMatch(error.stdout, /"kind":"receipt"/);
        return true;
      });
    }
    assert.ok(events.every(e => e.event !== 'unexpected_request' && e.event !== 'bad_contract'));

    const job = makeJob(offer, loadKey(n.buyerKey), 4, { prompt: 'cancel' });
    const response = await exchange(n.sellerOrigin, JOBS, { method: 'POST', payload: job });
    assert.equal(response.statusCode, 200);
    for await (const chunk of response) {
      assert.match(chunk.toString(), /"kind":"chunk"/);
      break; // destroys the buyer connection before a receipt
    }
    await eventually(() => events.find(e => e.event === 'upstream_cancelled'), 'seller aborted Ollama after disconnect');
  }, {
    sellerArgs: ['--connector-cmd', [process.execPath, connector, '--model', model, '--port', port].join(' ')],
    buyerArgs: ['--bid-service', service, '--bid-model', model],
  });
});
