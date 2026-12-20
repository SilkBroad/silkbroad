import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeFile, mkdir } from 'node:fs/promises';
import { resolve, isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startNode } from '../../src/node.mjs';
import { mock } from '../../src/inference.mjs';
import { publicID, envelopeID } from '../../src/protocol.mjs';
import { getJSON, LISTINGS } from '../../src/transport.mjs';
import { createPeerBuyer } from './buyer.mjs';
import { attachSellerBridge, peerID, startPeerTransport } from './transport.mjs';

const newKey = () => generateKeyPairSync('ed25519').privateKey;
const direct = node => node.getMultiaddrs().find(address => !address.toString().includes('/p2p-circuit')).toString();
const routeVia = (relay, seller) => direct(relay) + '/p2p-circuit/p2p/' + seller.peerId.toString();

export async function runExperiment({ realAdapter, outputDirectory } = {}) {
  const startedAt = new Date().toISOString();
  if (outputDirectory) {
    assert.ok(isAbsolute(outputDirectory), 'private evidence directory must be absolute');
    await mkdir(outputDirectory, { mode: 0o700 }); // exclusive before any dispatch
  }
  const keys = { buyer: newKey(), seller: newKey(), relayA: newKey(), relayB: newKey(), ...(realAdapter ? { real: newKey() } : {}) };
  const ids = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, publicID(key)]));
  const allowedKeys = Object.values(ids), relayKeys = [ids.relayA, ids.relayB];
  const nodes = [], sellers = [], events = [], records = [];
  let invocations = 0, slow = false, cancelled = 0;
  const adapter = { ...mock, async *stream(input, signal) {
    invocations++;
    try {
      if (slow) { yield 'partial'; await sleep(10000, undefined, { signal }); yield 'late'; }
      else yield* mock.stream(input, signal);
    } finally { if (signal.aborted) cancelled++; }
  } };
  const observe = event => { events.push(event); if (process.env.SILKBROAD_TRANSPORT_TRACE === '1') console.error(JSON.stringify(event)); };
  try {
    for (const name of ['relayA', 'relayB']) {
      const node = await startPeerTransport({ key: keys[name], allowedKeys, relayKeys, relay: true });
      nodes.push(node); keys[name + 'Node'] = node;
    }
    const relayA = keys.relayANode, relayB = keys.relayBNode;
    const sellerNode = await startPeerTransport({ key: keys.seller, allowedKeys, relayKeys, listenRelays: [direct(relayA), direct(relayB)] });
    nodes.push(sellerNode);
    const buyerNode = await startPeerTransport({ key: keys.buyer, allowedKeys, relayKeys });
    nodes.push(buyerNode);
    const http = await startNode({ key: keys.seller, listen: '127.0.0.1:0', peers: [{ id: ids.buyer, origin: 'http://127.0.0.1:1' }], price: 3, adapter, pullInterval: 60000 });
    sellers.push(http);
    await attachSellerBridge({ node: sellerNode, seller: http, buyerKeys: [ids.buyer], observe });
    const [offer] = await getJSON(http.origin, LISTINGS);
    const peer = { id: ids.seller, origin: http.origin };
    const options = { peer, offer, service: mock.id, model: 'mock-echo', prompt: 'Synthetic private transport check.', maxPrice: 4, observe };
    const buyer = createPeerBuyer({ node: buyerNode, key: keys.buyer, totalCap: 20, relayKeys });
    let chunks = [];
    const collect = chunk => chunks.push(chunk);
    const record = async (scenario, result, selectedOffer, selectedPeer) => {
      const evidence = { scenario, offer: selectedOffer, peer: selectedPeer, chunks, ...result };
      records.push(evidence);
      if (outputDirectory) await writeFile(resolve(outputDirectory, scenario + '.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      chunks = [];
    };
    options.onChunk = collect;
    const directResult = await buyer.buy({ ...options, route: direct(sellerNode) });
    assert.equal(directResult.transport.path, 'direct');
    await record('direct', directResult, offer, peer);
    const relayResult = await buyer.buy({ ...options, route: routeVia(relayA, sellerNode) });
    assert.equal(relayResult.transport.path, 'relayed');
    assert.equal(relayResult.transport.limited, true);
    await record('relay-a', relayResult, offer, peer);
    await relayA.stop(); // no job in flight; next request is a new buyer-signed job
    const alternate = await buyer.buy({ ...options, route: routeVia(relayB, sellerNode) });
    assert.equal(alternate.transport.path, 'relayed');
    assert.notEqual(alternate.requestHash, relayResult.requestHash);
    assert.notEqual(alternate.job.body.requestId, relayResult.job.body.requestId);
    await record('fresh-relay-b', alternate, offer, peer);

    const beforeWrong = invocations;
    const wrong = createPeerBuyer({ node: buyerNode, key: keys.buyer, totalCap: 4, relayKeys });
    // Socket belongs to relay B but endpoint claims the seller identity: Noise must refuse it.
    const impostorRoute = direct(relayB).replace('/p2p/' + peerID(ids.relayB), '/p2p/' + peerID(ids.seller));
    await assert.rejects(wrong.buy({ ...options, route: impostorRoute }));
    assert.equal(invocations, beforeWrong);
    assert.equal(wrong.status().dispatches, 0);

    let realSummary;
    if (realAdapter) {
      const realNode = await startPeerTransport({ key: keys.real, allowedKeys, relayKeys, listenRelays: [direct(relayB)] });
      nodes.push(realNode);
      const realHttp = await startNode({ key: keys.real, listen: '127.0.0.1:0', peers: [{ id: ids.buyer, origin: 'http://127.0.0.1:1' }], price: 3, adapter: realAdapter, pullInterval: 60000 });
      sellers.push(realHttp);
      await attachSellerBridge({ node: realNode, seller: realHttp, buyerKeys: [ids.buyer], observe });
      const [realOffer] = await getJSON(realHttp.origin, LISTINGS);
      const realBuyer = createPeerBuyer({ node: buyerNode, key: keys.buyer, totalCap: 4, relayKeys });
      let realChunks = 0;
      const result = await realBuyer.buy({ peer: { id: ids.real, origin: realHttp.origin }, offer: realOffer,
        route: routeVia(relayB, realNode), service: realAdapter.id, model: realAdapter.details.model,
        prompt: 'Once upon a time, a small bird', maxPrice: 4, observe, onChunk(chunk) { realChunks++; collect(chunk); } });
      assert.equal(result.transport.path, 'relayed');
      await record('real-llama-relay-b', result, realOffer, { id: ids.real, origin: realHttp.origin });
      realSummary = { applicationPath: result.transport.path, chunks: realChunks, outputBytes: Buffer.byteLength(result.output), verifiedReceipts: 1,
        requestHash: result.requestHash, receiptHash: envelopeID(result.receipt), simulatedCharged: result.receipt.body.simulatedCharged };
    }

    slow = true;
    const lossBuyer = createPeerBuyer({ node: buyerNode, key: keys.buyer, totalCap: 4, relayKeys });
    let lossStopped;
    const startLoss = events.length, beforeLoss = invocations;
    let lossChunks = 0;
    await assert.rejects(lossBuyer.buy({ ...options, route: routeVia(relayB, sellerNode),
      onChunk() { lossChunks++; if (lossChunks === 1) lossStopped = relayB.stop(); } }));
    await lossStopped;
    await sleep(100);
    const lossEvents = events.slice(startLoss);
    const state = lossBuyer.status();
    assert.equal(invocations - beforeLoss, 1);
    assert.equal(state.dispatches, 1);
    assert.equal(state.held, 4);
    assert.equal(state.uncertain, true);
    assert.equal(lossChunks, 1);
    assert.equal(lossEvents.filter(event => event.event === 'forwarded-frame' && event.kind === 'receipt').length, 0);
    await assert.rejects(lossBuyer.buy({ ...options, route: direct(sellerNode) }), /unconfirmed/);
    assert.equal(invocations - beforeLoss, 1);
    const successful = records.map(record => ({ scenario: record.scenario, applicationPath: record.transport.path,
      limited: record.transport.limited, requestHash: record.requestHash, receiptHash: envelopeID(record.receipt), verifiedReceipts: 1 }));
    const report = { startedAt, completedAt: new Date().toISOString(), sourceBase: 'b2d68d21c837a36612e2d1c83d0596a7cfdd6e0d',
      scope: 'owned-loopback-only; simulated credits; not NAT proof', dcutrConfigured: true, natTraversalVerified: false,
      successful, wrongSeller: { adapterInvocations: invocations - beforeWrong - 1, dispatches: wrong.status().dispatches, identityHandshakeRefused: true },
      loss: { chunks: lossChunks, adapterInvocations: invocations - beforeLoss, dispatches: state.dispatches, forwardedFinalReceipts: 0,
        verifiedFinalReceipts: 0, reservedCapHeld: state.held, retryBlocked: true, cancellations: cancelled },
      ...(realSummary ? { realLlama: realSummary } : {}) };
    if (outputDirectory) {
      await writeFile(resolve(outputDirectory, 'records.json'), JSON.stringify(records, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await writeFile(resolve(outputDirectory, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    return report;
  } finally {
    await Promise.allSettled(sellers.map(seller => seller.stop()));
    await Promise.allSettled(nodes.map(node => node.stop()));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.includes('--run') || args.some(arg => !['--run', '--real-llama', '--out'].includes(arg) && args[args.indexOf(arg) - 1] !== '--out')) {
    throw new Error('usage: node integration/peer-transport/smoke.mjs --run [--real-llama] [--out PRIVATE_DIRECTORY]');
  }
  let runtime;
  try {
    if (args.includes('--real-llama')) {
      const { startCachedLlama } = await import('./cached-llama.mjs');
      runtime = await startCachedLlama();
    }
    const out = args.indexOf('--out');
    if (runtime && out < 0) throw new Error('--real-llama requires --out NEW_PRIVATE_DIRECTORY');
    const report = await runExperiment({ realAdapter: runtime?.adapter, outputDirectory: out < 0 ? undefined : args[out + 1] });
    if (runtime) {
      assert.equal(runtime.calls(), 1);
      report.realLlama = { ...report.realLlama, modelDispatches: runtime.calls(), ...runtime.artifactEvidence };
      await writeFile(resolve(args[out + 1], 'runtime-evidence.json'), JSON.stringify(report.realLlama, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
    console.log(JSON.stringify(report, null, 2));
  } finally { await runtime?.stop(); }
}
