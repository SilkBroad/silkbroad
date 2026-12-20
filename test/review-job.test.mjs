import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { envelopeID, publicID, sha256, sign } from '../src/protocol.mjs';
import { REVIEW_SERVICE, reviewInput, reviewService } from '../src/review-service.mjs';
import { checkAttestation } from '../src/verification.mjs';
import { createMcpServer } from '../src/mcp.mjs';
import { loadKey } from '../src/protocol.mjs';
import { SpendLimits } from '../src/spend-limits.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;

test('the demo reviewer streams a signed attestation and refuses input that does not bind', async () => {
  const sellerKey = key(), reviewerKey = key(), buyerKey = key();
  const seller = publicID(sellerKey);
  const job = sign('job', { requestId: 'r1', seller, input: { prompt: 'hi' } }, buyerKey);
  const output = '{"greeting":"hello"}';
  const receipt = sign('receipt', {
    outputHash: sha256(Buffer.from(output)), requestHash: envelopeID(job), seq: 1,
    simulatedCharged: 3, settlement: 'local-simulation-only',
  }, sellerKey);
  const reviewer = reviewService(reviewerKey);
  assert.equal(reviewer.id, REVIEW_SERVICE);
  const input = reviewInput({ job, output, receipt });
  reviewer.validate(input);
  let text = '';
  for await (const chunk of reviewer.stream(input, new AbortController().signal)) {
    assert.ok(chunk.length <= 256);
    text += chunk;
  }
  assert.deepEqual(checkAttestation({ verifier: publicID(reviewerKey), seller, receipt, attestation: JSON.parse(text) }),
    { method: 'json-object-v1', passes: true, score: null, evidence: null });
  assert.throws(() => reviewer.validate({ ...input, output: '{"greeting":"bye"}' }), /output does not match receipt/);
  assert.throws(() => reviewService(sellerKey).validate(input), /seller cannot attest/);
  assert.throws(() => reviewer.validate({ seller }), /keys|missing|unexpected/i);
  assert.throws(() => reviewInput({ job, receipt, output: 'x'.repeat(8192) }), /too large to review/);
});

test('buyer, seller and reviewer trade locally; the paid review changes the seller rank', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-review-job-'));
  const children = [];
  try {
    const binds = await ports(4);
    const [buyer, cheap, dear, reviewer] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    const [, , , reviewerNode] = await Promise.all([
      serve(cheap, '--offer', '2', '--peer=' + buyer.peer), serve(dear, '--offer', '3', '--peer=' + buyer.peer),
      serve(buyer, '--peer=' + cheap.peer, '--peer=' + dear.peer, '--peer=' + reviewer.peer),
      serve(reviewer, '--review-service', '--offer', '1', '--peer=' + buyer.peer),
    ]);
    assert.equal(reviewerNode.id, reviewer.id);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 3, 'buyer view');
    const saved = join(dir, 'attestation.json');
    const buy = ['buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + cheap.peer, '--peer=' + dear.peer,
      '--cap', '4', '--prompt', 'Hello'];
    await assert.rejects(cli(...buy, '--attestation-out', saved), /require --review-with/);
    const lines = (await cli(...buy, '--review-with=' + reviewer.peer, '--review-cap', '1', '--attestation-out', saved))
      .split('\n').map(line => JSON.parse(line));
    const attestation = lines.pop(), reviewReceipt = lines.pop(), receipt = lines.pop();
    assert.equal(receipt.publicKey, cheap.id);
    // The review is its own job: a separate receipt from the reviewer, charged at the reviewer's price.
    assert.equal(reviewReceipt.kind, 'receipt');
    assert.equal(reviewReceipt.publicKey, reviewer.id);
    assert.equal(reviewReceipt.body.simulatedCharged, 1);
    assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')), attestation);
    // "mock: Hello" is not a JSON object, so json-object-v1 fails it.
    assert.deepEqual(checkAttestation({ verifier: reviewer.id, seller: cheap.id, receipt, attestation }),
      { method: 'json-object-v1', passes: false, score: null, evidence: null });
    const sellers = async (...extra) => JSON.parse(await cli('list', '--node', buyer.origin, '--attestation', saved, ...extra))
      .filter(listing => listing.body.service !== REVIEW_SERVICE).map(listing => listing.publicKey);
    assert.deepEqual(await sellers('--trust-reporter=' + reviewer.id), [dear.id, cheap.id]);
    const next = (await cli(...buy, '--attestation', saved, '--trust-reporter=' + reviewer.id)).split('\n');
    assert.equal(JSON.parse(next.at(-1)).publicKey, dear.id);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('mcp --review-with buys a review after each completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-review-api-'));
  const children = [];
  try {
    const binds = await ports(3);
    const [buyer, seller, reviewer] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(seller, '--offer', '2', '--peer=' + buyer.peer),
      serve(buyer, '--peer=' + seller.peer, '--peer=' + reviewer.peer),
      serve(reviewer, '--review-service', '--offer', '1', '--peer=' + buyer.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 2, 'buyer view');
    const settings = { node: buyer.origin, key: loadKey(buyer.key), cap: 4,
      peers: [{ id: seller.id, origin: seller.origin }], reviewers: [{ id: reviewer.id, origin: reviewer.origin }], reviewCap: 1 };

    const mcp = createMcpServer(settings);
    const reply = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'buy_inference', arguments: { prompt: 'Hello agent' } } });
    const bought = reply.result.structuredContent;
    assert.equal(reply.result.isError, false);
    assert.equal(bought.output, 'mock: Hello agent');
    assert.equal(bought.review.reviewer, reviewer.id);
    assert.equal(bought.review.passes, false);
    assert.equal(bought.review.attestation.publicKey, reviewer.id);

    // A review that cannot be bought is reported, never hiding the verified completion.
    const strict = createMcpServer({ ...settings, reviewCap: 0 });
    const kept = (await strict.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'buy_inference', arguments: { prompt: 'x' } } })).result.structuredContent;
    assert.equal(kept.output, 'mock: x');
    assert.match(kept.review.error, /./);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('reviews bought by buy and mcp count against the daily spend caps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-review-caps-'));
  const children = [];
  try {
    const binds = await ports(3);
    const [buyer, seller, reviewer] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(seller, '--offer', '2', '--peer=' + buyer.peer),
      serve(buyer, '--peer=' + seller.peer, '--peer=' + reviewer.peer),
      serve(reviewer, '--review-service', '--offer', '1', '--peer=' + buyer.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 2, 'buyer view');
    const journal = join(dir, 'spend.sqlite');
    const spent = () => {
      const limits = new SpendLimits(journal, { dailyCap: 7 });
      try { return [limits.spentToday(seller.id).seller, limits.spentToday(reviewer.id).seller]; } finally { limits.close(); }
    };

    await cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4', '--prompt', 'Hello',
      '--review-with=' + reviewer.peer, '--review-cap', '1', '--spend-journal', journal, '--daily-cap', '7');
    assert.deepEqual(spent(), [2, 1], 'the review is journaled under the reviewer');

    const limits = new SpendLimits(journal, { dailyCap: 7 });
    const settings = { node: buyer.origin, key: loadKey(buyer.key), cap: 4, limits,
      peers: [{ id: seller.id, origin: seller.origin }], reviewers: [{ id: reviewer.id, origin: reviewer.origin }], reviewCap: 1 };
    const mcp = createMcpServer(settings);
    const first = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'buy_inference', arguments: { prompt: 'Hi' } } });
    assert.equal(first.result.structuredContent.review.price, 1);
    assert.deepEqual(spent(), [4, 2]);

    // 6 of 7 spent: the completion (2) no longer fits, so MCP refuses before buying anything.
    const reply = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'buy_inference', arguments: { prompt: 'x' } } });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /daily spend cap reached/);
    limits.close();
    assert.deepEqual(spent(), [4, 2]);
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});

test('connector buys (--input) save the signed job and buy a paid review (#166)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-review-input-'));
  const children = [];
  try {
    const binds = await ports(3);
    const [buyer, seller, reviewer] = await Promise.all(binds.map(async (bind, i) => {
      const file = join(dir, 'peer-' + i), origin = 'http://' + bind;
      const id = await cli('keygen', '--out', file);
      return { bind, origin, key: file, id, peer: id + '@' + origin };
    }));
    const connector = new URL('../examples/connectors/word-count.mjs', import.meta.url).pathname;
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    await Promise.all([
      serve(seller, '--offer', '2', '--peer=' + buyer.peer, '--connector', connector),
      serve(buyer, '--peer=' + seller.peer, '--peer=' + reviewer.peer),
      serve(reviewer, '--review-service', '--offer', '1', '--peer=' + buyer.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 2, 'buyer view');
    const jobFile = join(dir, 'job.json'), saved = join(dir, 'attestation.json');
    const buy = ['buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      '--service', 'text/word-count-v1', '--input', '{"text":"one two"}'];
    await assert.rejects(cli(...buy, '--grant-out', join(dir, 'grant.json'), '--review-with=' + reviewer.peer, '--review-cap', '1'),
      /cannot review a sealed --grant-out/);
    const lines = (await cli(...buy, '--job-out', jobFile, '--review-with=' + reviewer.peer, '--review-cap', '1', '--attestation-out', saved))
      .trim().split('\n').map(line => JSON.parse(line));
    const attestation = lines.pop(), reviewReceipt = lines.pop(), receipt = lines.pop();
    assert.equal(JSON.parse(lines.map(frame => frame.body.text).join('')).words, 2);
    assert.equal(receipt.publicKey, seller.id);
    const job = JSON.parse(await readFile(jobFile, 'utf8'));
    assert.equal(envelopeID(job), receipt.body.requestHash, 'the saved job is the one the receipt covers');
    assert.equal(reviewReceipt.publicKey, reviewer.id);
    assert.equal(reviewReceipt.body.simulatedCharged, 1);
    assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')), attestation);
    // The word count is a JSON object, so json-object-v1 passes it.
    assert.deepEqual(checkAttestation({ verifier: reviewer.id, seller: seller.id, receipt, attestation }),
      { method: 'json-object-v1', passes: true, score: null, evidence: null });
  } finally { await stopNodes(children); await rm(dir, { recursive: true, force: true }); }
});
