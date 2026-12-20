import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { canonical, clock, envelopeID, publicID, sha256, sign } from '../src/protocol.mjs';

test('buyer refuses truncated, misbound, forged, and over-cap terminal receipts', async t => {
  const seller = generateKeyPairSync('ed25519').privateKey;
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const wrongKey = generateKeyPairSync('ed25519').privateKey;
  let messages;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain the observed job */ }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.end(messages.map(m => canonical(m) + '\n').join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const peer = { id: publicID(seller), origin };
  const now = clock();
  const offer = sign('listing', {
    origin, service: 'inference/mock-v1', side: 'offer', issuedAt: now, expiresAt: now + 30,
    terms: { unit: 'simulated-credit/job', price: 3 }, details: { model: 'mock-echo' },
  }, seller);
  const job = makeJob(offer, buyer, 4, { prompt: 'a' });
  const requestHash = envelopeID(job);
  const chunk = { requestHash, seq: 0, text: 'mock: a' };
  const receipt = {
    requestHash, seq: 1, outputHash: sha256(Buffer.from(chunk.text)),
    simulatedCharged: 3, settlement: 'local-simulation-only',
  };
  const signed = sign('chunk', chunk, seller);
  for (const [frames, error] of [
    [[signed], /without a receipt/],
    [[sign('chunk', { ...chunk, seq: 1 }, seller)], /sequence/],
    [[signed, sign('receipt', { ...receipt, requestHash: '0'.repeat(64) }, seller)], /sequence/],
    [[signed, sign('receipt', receipt, wrongKey)], /unexpected signer/],
    [[signed, sign('receipt', { ...receipt, outputHash: '0'.repeat(64) }, seller)], /does not match/],
    [[signed, sign('receipt', { ...receipt, simulatedCharged: 5 }, seller)], /simulated charge/],
    [[signed, sign('receipt', { ...receipt, simulatedCharged: 2 }, seller)], /charge does not match/],
    [[sign('receipt', { ...receipt, seq: 0 }, seller)], /receipt without output/],
    [[signed, sign('receipt', receipt, seller), signed], /frame after receipt/],
  ]) {
    messages = frames;
    await assert.rejects(requestJob(peer, offer, job), error);
  }
});
