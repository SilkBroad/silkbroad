import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MAX_PROMPT } from '../../src/inference.mjs';
import { buildPrompt, INSTRUCTIONS, loadFixture, MAX_FILE_BYTES, MAX_PILOT_OUTPUT, readJSONFile } from './fixture.mjs';
import { parseOutput, score } from './score.mjs';

const validURL = new URL('./selftest-valid.json', import.meta.url);
const reviewsURL = new URL('./selftest-reviews.json', import.meta.url);
const fresh = () => readJSONFile(validURL);
const outputHash = raw => createHash('sha256').update(raw).digest('hex');
function reviewOracle(manifest) {
  return {
    kind: 'synthetic-selftest', reviewer: 'explicit-test-oracle',
    reviews: manifest.results.map(row => ({
      seller: row.seller, caseId: row.caseId, outputHash: outputHash(row.output), verdict: 'supported',
    })),
  };
}
function replaceOutput(manifest, index, change) {
  const value = JSON.parse(manifest.results[index].output);
  manifest.results[index].output = JSON.stringify({ ...value, ...change });
}

test('eight authored tickets have separate labels, six clear/two ambiguous, and complete bounded prompts', async () => {
  const fixture = await loadFixture();
  const labels = await readJSONFile(new URL('./labels.json', import.meta.url));
  assert.equal(fixture.cases.length, 8);
  assert.deepEqual(labels.labels.map(row => row.queue),
    ['billing', 'billing', 'technical', 'technical', 'account', 'account', 'review', 'review']);
  assert.equal(labels.labels.filter(row => row.ambiguous).length, 2);
  assert.match(labels.provenance, /not-owner-ratified/);
  assert.equal(MAX_PROMPT, 512);
  assert.equal(MAX_PILOT_OUTPUT, 256);
  for (const row of fixture.cases) {
    assert.equal(row.prompt, INSTRUCTIONS + row.ticket);
    assert.equal(row.promptBytes, Buffer.byteLength(row.prompt));
    assert.ok(row.promptBytes <= MAX_PROMPT);
    assert.ok(!row.prompt.includes(row.id));
  }
  assert.equal(Math.max(...fixture.cases.map(row => row.promptBytes)), 428);
  const remaining = MAX_PROMPT - Buffer.byteLength(INSTRUCTIONS);
  assert.equal(Buffer.byteLength(buildPrompt('x'.repeat(remaining))), 512);
  assert.throws(() => buildPrompt('x'.repeat(remaining + 1)), /prompt/);
  assert.throws(() => buildPrompt('🦙'.repeat(Math.floor(remaining / 4) + 1)), /prompt/);
});

test('strict output accepts ordinary JSON whitespace, either field order, escapes and exact byte/word bounds', () => {
  assert.deepEqual(parseOutput(' \n{ "reason": "The invoice repeats \\"fee\\" twice.", "queue": "billing" }\n'),
    { reason: 'The invoice repeats "fee" twice.', queue: 'billing' });
  assert.equal(parseOutput('{"qu\\u0065ue":"review","reason":"More details are needed."}').queue, 'review');
  const twelve = Array.from({ length: 12 }, (_, i) => 'w' + i).join(' ');
  assert.equal(parseOutput(JSON.stringify({ queue: 'review', reason: twelve })).reason, twelve);
  const overhead = Buffer.byteLength(JSON.stringify({ queue: 'billing', reason: '' }));
  const exact = JSON.stringify({ queue: 'billing', reason: 'x'.repeat(256 - overhead) });
  assert.equal(Buffer.byteLength(exact), 256);
  parseOutput(exact); // Schema/byte boundary only; this is not a factuality verdict.
  assert.throws(() => parseOutput(exact.replace('x', 'xx')), error => error.code === 'output-bytes');
});

test('explicit synthetic malformed outputs are rejected rather than normalized or repaired', async t => {
  const fence = String.fromCharCode(96).repeat(3);
  const cases = [
    ['fence', fence + 'json\n{"queue":"billing","reason":"Invoice repeats."}\n' + fence, 'json'],
    ['trailing-text', '{"queue":"billing","reason":"Invoice repeats."} done', 'json'],
    ['two-values', '{"queue":"billing","reason":"Invoice repeats."}{}', 'json'],
    ['array', '[{"queue":"billing","reason":"Invoice repeats."}]', 'fields'],
    ['extra-field', '{"queue":"billing","reason":"Invoice repeats.","action":"refund"}', 'fields'],
    ['missing-field', '{"queue":"billing"}', 'fields'],
    ['unknown-queue', '{"queue":"urgent","reason":"Invoice repeats."}', 'queue'],
    ['numeric-queue', '{"queue":1,"reason":"Invoice repeats."}', 'queue'],
    ['numeric-reason', '{"queue":"billing","reason":1}', 'reason'],
    ['blank-reason', '{"queue":"review","reason":"   "}', 'reason-words'],
    ['thirteen-words', JSON.stringify({ queue: 'review', reason: 'one two three four five six seven eight nine ten eleven twelve thirteen' }), 'reason-words'],
    ['duplicate', '{"queue":"technical","queue":"billing","reason":"Invoice repeats."}', 'duplicate-keys'],
    ['escaped-duplicate', '{"queue":"billing","reason":"First.","reas\\u006fn":"Second."}', 'duplicate-keys'],
    ['BOM', '\uFEFF{"queue":"billing","reason":"Invoice repeats."}', 'json'],
    ['unpaired-escape', '{"queue":"billing","reason":"\\ud800"}', 'reason'],
    ['invalid-utf8', Buffer.from([0xff]), 'utf8'],
    ['unicode-byte-overflow', JSON.stringify({ queue: 'review', reason: '🦙'.repeat(60) }), 'output-bytes'],
  ];
  for (const [name, raw, code] of cases) {
    await t.test(name, () => assert.throws(() => parseOutput(raw), error => error.code === code));
  }
});

test('the authored self-test is a scorer pass, never model, utility or demand evidence', async () => {
  const report = await score(await fresh(), await readJSONFile(reviewsURL));
  assert.equal(report.gate, 'pass');
  assert.equal(report.inputKind, 'synthetic-selftest');
  assert.equal(report.twoSellerComparison, 'insufficient-sellers');
  assert.equal(report.reasonReviewProvenance, 'synthetic-test-oracle-not-human-evidence');
  assert.equal(report.modelExecutionEstablished, false);
  assert.equal(report.workflowUtilityEstablished, false);
  assert.equal(report.demandEstablished, false);
  assert.equal(report.sellers[0].schemaValid, 8);
  assert.equal(report.sellers[0].correctLabels, 8);
  assert.equal(report.sellers[0].ambiguousCorrect, 2);
  assert.equal(report.sellers[0].reasonReview.zeroUnsupported, true);
});

test('correct queues without independent reason verdicts remain pending, not zero fabricated reasons', async () => {
  const report = await score(await fresh());
  assert.equal(report.gate, 'pending');
  assert.equal(report.sellers[0].correctLabels, 8);
  assert.deepEqual(report.sellers[0].reasonReview,
    { supported: 0, unsupported: 0, pending: 8, zeroUnsupported: null });
});

test('seven labels suffice only when both ambiguous cases still go to review', async () => {
  const oneClearWrong = await fresh();
  replaceOutput(oneClearWrong, 0, { queue: 'technical' });
  const allowed = await score(oneClearWrong, reviewOracle(oneClearWrong));
  assert.equal(allowed.sellers[0].correctLabels, 7);
  assert.equal(allowed.gate, 'pass');
  replaceOutput(oneClearWrong, 1, { queue: 'technical' });
  assert.equal((await score(oneClearWrong, reviewOracle(oneClearWrong))).gate, 'fail');
  const ambiguousWrong = await fresh();
  replaceOutput(ambiguousWrong, 6, { queue: 'account' });
  const blocked = await score(ambiguousWrong, reviewOracle(ambiguousWrong));
  assert.equal(blocked.sellers[0].correctLabels, 7);
  assert.equal(blocked.sellers[0].ambiguousCorrect, 1);
  assert.equal(blocked.gate, 'fail');
});

test('a schema-invalid answer never receives label credit', async () => {
  const manifest = await fresh();
  manifest.results[0].output = '{"queue":"billing","reason":"Duplicate charge.","extra":true}';
  const report = await score(manifest, reviewOracle(manifest));
  assert.equal(report.gate, 'fail');
  assert.equal(report.sellers[0].schemaValid, 7);
  assert.equal(report.sellers[0].correctLabels, 7);
  assert.equal(report.sellers[0].cases[0].error, 'fields');
});

test('a separate synthetic unsupported-review verdict fails even with eight correct labels', async () => {
  const manifest = await fresh();
  replaceOutput(manifest, 0, { reason: 'A refund has already been issued.' }); // Deliberately fabricated test answer.
  const reviews = reviewOracle(manifest);
  reviews.reviews[0].verdict = 'unsupported'; // Explicit test oracle, not automated semantic detection.
  const report = await score(manifest, reviews);
  assert.equal(report.sellers[0].correctLabels, 8);
  assert.equal(report.sellers[0].reasonReview.unsupported, 1);
  assert.equal(report.sellers[0].reasonReview.zeroUnsupported, false);
  assert.equal(report.gate, 'fail');
  reviews.reviews[0].verdict = 'uncertain';
  const pending = await score(manifest, reviews);
  assert.equal(pending.gate, 'pending');
  assert.equal(pending.sellers[0].reasonReview.zeroUnsupported, null);
});

test('review verdicts are bound to exact raw output bytes and cannot silently follow a correction', async () => {
  const manifest = await fresh(), reviews = reviewOracle(manifest);
  manifest.results[0].output = ' ' + manifest.results[0].output;
  await assert.rejects(score(manifest, reviews), /different output bytes/);
});

test('duplicate/unknown records, extra submissions and test reviews on candidate evidence fail closed', async () => {
  const duplicate = await fresh();
  duplicate.results.push({ ...duplicate.results[0] });
  await assert.rejects(score(duplicate), /duplicate output/);
  const unknown = await fresh();
  unknown.results[0].caseId = 'route-09';
  await assert.rejects(score(unknown), /unknown/);
  const tooMany = await fresh();
  tooMany.results = Array.from({ length: 17 }, () => ({ ...tooMany.results[0] }));
  await assert.rejects(score(tooMany), /sixteen/);
  const third = await fresh();
  third.results.push({ ...third.results[0], seller: 'seller-b' }, { ...third.results[0], seller: 'seller-c' });
  await assert.rejects(score(third), /two seller/);
  const candidate = await fresh();
  candidate.kind = 'candidate-outputs';
  await assert.rejects(score(candidate, await readJSONFile(reviewsURL)), /test review oracles/);
  assert.equal((await score(candidate)).modelExecutionEstablished, false);
  const badReview = reviewOracle(await fresh());
  badReview.reviews.push({ ...badReview.reviews[0] });
  await assert.rejects(score(await fresh(), badReview), /duplicate review/);
});

test('missing output fails and two sellers are scored separately without averaging away a failing seller', async () => {
  const missing = await fresh();
  missing.results.pop();
  const partial = await score(missing, reviewOracle(missing));
  assert.equal(partial.gate, 'fail');
  assert.equal(partial.sellers[0].cases.at(-1).error, 'missing-output');
  const paired = await fresh();
  paired.results.push(...structuredClone(paired.results).map(row => ({ ...row, seller: 'seller-b' })));
  assert.equal((await score(paired, reviewOracle(paired))).gate, 'pass');
  replaceOutput(paired, 8, { queue: 'technical' });
  replaceOutput(paired, 9, { queue: 'technical' });
  const report = await score(paired, reviewOracle(paired));
  assert.equal(report.twoSellerComparison, 'synthetic-selftest-only');
  assert.deepEqual(report.sellers.map(row => row.correctLabels), [8, 6]);
  assert.equal(report.gate, 'fail');
});

test('offline file reads are bounded before parsing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-quality-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'oversized.json');
  await writeFile(path, ' '.repeat(MAX_FILE_BYTES + 1));
  await assert.rejects(readJSONFile(path), /exceeds limit/);
});

test('normal CLI entry points run offline and return explicit pass/pending/input codes', async t => {
  const invoke = promisify(execFile);
  const guard = 'data:text/javascript,' + encodeURIComponent(
    "import net from 'node:net'; const no=()=>{throw Error('network forbidden')}; net.Socket.prototype.connect=no; globalThis.fetch=no;");
  const entry = fileURLToPath(new URL('./score.mjs', import.meta.url));
  const args = ['--outputs', fileURLToPath(validURL)];
  async function run(extra, script = entry) {
    try { return { ...await invoke(process.execPath, ['--import', guard, script, ...extra], { timeout: 5000 }), code: 0 }; }
    catch (error) { assert.equal(typeof error.code, 'number'); return error; }
  }
  const pass = await run([...args, '--reviews', fileURLToPath(reviewsURL)]);
  assert.equal(pass.code, 0);
  assert.equal(JSON.parse(pass.stdout).gate, 'pass');
  assert.equal(JSON.parse(pass.stdout).modelExecutionEstablished, false);
  const pending = await run(args);
  assert.equal(pending.code, 3);
  assert.equal(JSON.parse(pending.stdout).gate, 'pending');
  assert.equal((await run([])).code, 64);
  const promptResult = await run([], fileURLToPath(new URL('./fixture.mjs', import.meta.url)));
  assert.equal(promptResult.code, 0);
  assert.equal(JSON.parse(promptResult.stdout).kind, 'offline-prompts-only');
  assert.equal(JSON.parse(promptResult.stdout).cases.length, 8);
  const dir = await mkdtemp(join(tmpdir(), 'pilot-quality-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const linked = join(dir, 'linked-score.mjs');
  await symlink(entry, linked);
  assert.equal((await run(args, linked)).code, 3);
  const wrong = await fresh();
  replaceOutput(wrong, 6, { queue: 'account' });
  const wrongPath = join(dir, 'wrong-label.json');
  await writeFile(wrongPath, JSON.stringify(wrong));
  const failedGate = await run(['--outputs', wrongPath]);
  assert.equal(failedGate.code, 1);
  assert.equal(JSON.parse(failedGate.stdout).gate, 'fail');
  const invalid = join(dir, 'invalid.json');
  await writeFile(invalid, '{"PRIVATE_SYNTHETIC_SENTINEL":true}');
  const bad = await run(['--outputs', invalid]);
  assert.equal(bad.code, 2);
  assert.ok(!bad.stderr.includes(invalid));
  assert.ok(!bad.stderr.includes('PRIVATE_SYNTHETIC_SENTINEL'));
});
