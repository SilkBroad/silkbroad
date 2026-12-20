import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { envelopeID, publicID, sha256, sign } from '../src/protocol.mjs';
import { PAID_SETTLEMENT } from '../src/transport.mjs';
import { attestOutput, checkAttestation, checkReceipt, METHOD } from '../src/verification.mjs';

const key = () => generateKeyPairSync('ed25519').privateKey;
test('an attestation binds to the seller receipt, request and output', () => {
  const sellerKey = key(), verifierKey = key(), buyerKey = key();
  const seller = publicID(sellerKey), verifier = publicID(verifierKey);
  const job = body => sign('job', { requestId: 'r1', seller, input: { prompt: 'hi' }, ...body }, buyerKey);
  const request = job({});
  const output = Buffer.from('{"greeting":"hello"}');
  const receiptBody = {
    outputHash: sha256(output), requestHash: envelopeID(request), seq: 1,
    simulatedCharged: 3, settlement: 'local-simulation-only',
  };
  const receipt = sign('receipt', receiptBody, sellerKey);
  const attestation = attestOutput({ verifierKey, seller, receipt, request, output });
  const args = { verifier, seller, receipt, attestation };
  assert.deepEqual(checkAttestation(args), { method: METHOD, passes: true, score: null, evidence: null });
  assert.throws(() => checkAttestation({ ...args, verifier: publicID(key()) }), /unexpected signer/);
  assert.throws(() => checkAttestation({ ...args, seller: publicID(key()) }), /unexpected signer/);
  assert.throws(() => checkAttestation({ ...args, verifier: seller }), /own result/);
  const another = sign('receipt', { ...receiptBody, requestHash: 'a'.repeat(64) }, sellerKey);
  assert.throws(() => checkAttestation({ ...args, receipt: another }), /different receipt/);
  const altered = { ...attestation, body: { ...attestation.body, passes: false } };
  assert.throws(() => checkAttestation({ ...args, attestation: altered }), /invalid signature/);
  const badMethod = sign('attestation', { ...attestation.body, method: 'no spaces' }, verifierKey);
  assert.throws(() => checkAttestation({ ...args, attestation: badMethod }), /invalid method/);
  const base = { verifierKey, seller, receipt, request, output };
  // Swapped output, swapped request, wrong seller key and self-review are refused before signing.
  assert.throws(() => attestOutput({ ...base, output: Buffer.from('{}') }), /output does not match/);
  assert.throws(() => attestOutput({ ...base, request: job({ requestId: 'r2' }) }), /request does not match/);
  assert.throws(() => attestOutput({ ...base, seller: publicID(key()) }), /unexpected signer/);
  assert.throws(() => attestOutput({ ...base, verifierKey: sellerKey }), /own result/);
  const forged = { ...request, body: { ...request.body, requestId: 'r3' } };
  assert.throws(() => attestOutput({ ...base, request: forged }), /invalid signature/);
  const otherSellerJob = job({ seller: publicID(key()) });
  const r2 = sign('receipt', { ...receiptBody, requestHash: envelopeID(otherSellerJob) }, sellerKey);
  assert.throws(() => attestOutput({ ...base, receipt: r2, request: otherSellerJob }), /different seller/);
  for (const bad of ['[]', 'not JSON', 'null', '"a string"']) {
    const bytes = Buffer.from(bad);
    const r = sign('receipt', { ...receiptBody, outputHash: sha256(bytes) }, sellerKey);
    assert.equal(attestOutput({ ...base, receipt: r, output: bytes }).body.passes, false);
  }
});

test('a reviewer signs a custom method with score and evidence, on a paid receipt', () => {
  const sellerKey = key(), verifierKey = key();
  const seller = publicID(sellerKey), verifier = publicID(verifierKey);
  const request = sign('job', { requestId: 'p1', seller }, key());
  const output = Buffer.from('a translated paragraph');
  const receipt = sign('receipt', {
    outputHash: sha256(output), requestHash: envelopeID(request), seq: 1,
    simulatedCharged: 3, settlement: PAID_SETTLEMENT,
  }, sellerKey);
  const evidence = sha256(Buffer.from('reviewer notes'));
  const base = { verifierKey, seller, receipt, request, output };
  const attestation = attestOutput({ ...base, method: 'human-review/translation-v1', passes: false, score: 40, evidence });
  assert.deepEqual(checkAttestation({ verifier, seller, receipt, attestation }),
    { method: 'human-review/translation-v1', passes: false, score: 40, evidence });
  assert.throws(() => attestOutput({ ...base, method: 'x-v1' }), /pass or fail/);
  assert.throws(() => attestOutput({ ...base, method: 'x-v1', passes: true, score: 101 }), /score/);
  assert.throws(() => attestOutput({ ...base, passes: true }), /computes its own/);
  assert.throws(() => checkReceipt(receipt, seller), /only simulated/);
  const weird = sign('receipt', { ...receipt.body, settlement: 'iou' }, sellerKey);
  assert.throws(() => attestOutput({ ...base, receipt: weird, method: 'x-v1', passes: true }), /unsupported receipt/);
});

test('a separate CLI verifier reports a failed check without changing a completed mock trade', async () => {
  await withNodes(async n => {
    const folder = await mkdtemp(join(tmpdir(), 'silkbroad-attest-'));
    try {
      const keyFile = join(folder, 'verifier.key'), output = join(folder, 'output.txt');
      const receipt = join(folder, 'receipt.json'), attestation = join(folder, 'attestation.json');
      const request = join(folder, 'job.json'), custom = join(folder, 'custom.json'), notes = join(folder, 'notes.txt');
      const verifier = await cli('keygen', '--out', keyFile);
      await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'live seller');
      const frames = (await cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
        '--cap', '4', '--prompt', 'Hello', '--job-out', request)).split('\n').map(JSON.parse);
      const terminal = frames.pop();
      assert.equal(terminal.body.simulatedCharged, 3);
      await writeFile(receipt, JSON.stringify(terminal) + '\n');
      await writeFile(output, frames.map(f => f.body.text).join(''));
      await writeFile(attestation, await cli('attest', '--key', keyFile, '--seller=' + n.sellerID,
        '--receipt', receipt, '--request', request, '--output', output));
      const verdict = await cli('check-attestation', '--verifier=' + verifier, '--seller=' + n.sellerID,
        '--receipt', receipt, '--attestation', attestation);
      assert.deepEqual(JSON.parse(verdict), { method: METHOD, passes: false, score: null, evidence: null });
      await writeFile(notes, 'greeting is fine');
      await writeFile(custom, await cli('attest', '--key', keyFile, '--seller=' + n.sellerID, '--receipt', receipt,
        '--request', request, '--output', output, '--method', 'tone-v1', '--pass', '--score', '90', '--evidence', notes));
      assert.deepEqual(JSON.parse(await cli('check-attestation', '--verifier=' + verifier, '--seller=' + n.sellerID,
        '--receipt', receipt, '--attestation', custom)),
      { method: 'tone-v1', passes: true, score: 90, evidence: sha256(Buffer.from('greeting is fine')) });
      await assert.rejects(cli('attest', '--key', keyFile, '--seller=' + n.sellerID, '--receipt', receipt,
        '--request', receipt, '--output', output), /wrong envelope/);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });
});
