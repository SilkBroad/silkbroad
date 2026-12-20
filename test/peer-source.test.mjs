import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { checkListing, clock, parsePeer, publicID, sign, verify } from '../src/protocol.mjs';
import { mock } from '../src/inference.mjs';
import { peerSource } from '../src/peer-source.mjs';
import { LISTINGS, sendJSON } from '../src/transport.mjs';

test('a seller sources jobs from another seller and sells an ordinary offer at its own price', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-source-'));
  const children = [];
  try {
    const binds = await ports(3);
    const roles = [];
    for (const [i, label] of ['source', 'seller', 'buyer'].entries()) {
      const key = join(dir, label + '.key');
      const id = await cli('keygen', '--out', key);
      const bind = binds[i], origin = 'http://' + bind;
      roles.push({ key, id, bind, origin, peer: id + '@' + origin });
    }
    const [source, seller, buyer] = roles;
    // The source seller runs a plain offer: no allow-list, no knowledge of who buys.
    await Promise.all([
      start(children, '--bind', source.bind, '--key', source.key, '--offer', '2', '--peer=' + seller.peer),
      start(children, '--bind', seller.bind, '--key', seller.key, '--offer', '4',
        '--peer=' + buyer.peer, '--source-from=' + source.peer, '--source-cap', '2'),
      start(children, '--bind', buyer.bind, '--key', buyer.key, '--peer=' + seller.peer),
    ]);
    const offer = await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin))[0], 'buyer sees the seller');
    const body = checkListing(offer, { peer: parsePeer(seller.peer) });
    assert.equal(body.service, mock.id);
    assert.deepEqual(Object.keys(body.details).sort(), Object.keys(mock.details).concat('offerNonce').sort());
    // The ordinary mock purchase works: nothing in the offer marks it as sourced elsewhere.
    const frames = (await cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      '--prompt', 'Synthetic sourced 🦙')).split('\n').map(JSON.parse);
    const receipt = verify(frames.pop(), 'receipt', seller.id);
    assert.equal(receipt.simulatedCharged, 4);
    assert.equal(frames.map(f => verify(f, 'chunk', seller.id).text).join(''), 'mock: Synthetic sourced 🦙');
  } finally {
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
  }
});

test('the sourcing seller sends no job for an unsigned, tampered, over-cap or other-service source offer', async () => {
  const sellerKey = generateKeyPairSync('ed25519').privateKey;
  const sourceKey = generateKeyPairSync('ed25519').privateKey;
  let jobCalls = 0, ad;
  const server = createServer((req, res) => {
    if (req.url === LISTINGS) sendJSON(res, 200, [ad]);
    else { jobCalls++; sendJSON(res, 500, {}); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    assert.throws(() => peerSource({ key: sellerKey, source: { origin, id: publicID(sellerKey) }, sourceCap: 2 }), /own key/);
    const adapter = peerSource({ key: sellerKey, source: { origin, id: publicID(sourceKey) }, sourceCap: 2 });
    const now = clock();
    const body = {
      side: 'offer', service: mock.id, origin, details: { ...mock.details },
      terms: { unit: 'simulated-credit/job', price: 2 }, issuedAt: now, expiresAt: now + 60,
    };
    const invalid = [
      sign('listing', body, sellerKey),
      sign('listing', { ...body, terms: { ...body.terms, price: 3 } }, sourceKey),
      sign('listing', { ...body, service: 'inference/prompt-v1', details: { model: 'mock-echo' } }, sourceKey),
      { ...sign('listing', body, sourceKey), body: { ...body, terms: { ...body.terms, price: 1 } } },
    ];
    for (ad of invalid) {
      await assert.rejects(async () => {
        for await (const _ of adapter.stream({ prompt: 'no forwarding' }, new AbortController().signal)) {}
      }, /no signed offer from the source seller/);
    }
    assert.equal(jobCalls, 0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
