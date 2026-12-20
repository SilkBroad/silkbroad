import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInputs, readFrozenBytes, readBytes, hashBytes, THRESHOLDS } from './fixture.mjs';
import { loadKey, score } from './score.mjs';

const fixture = await loadInputs(), labels = await loadKey(fixture);
function manufactured(sellers = ['test-a']) {
  const results = sellers.flatMap(seller => fixture.cases.map(item => {
    const label = labels.get(item.id);
    return { seller, caseId: item.id,
      output: JSON.stringify({ queue: label.queue, reason: label.basis[0] }) };
  }));
  const manifest = { kind: 'synthetic-selftest', freezeSha256: fixture.freezeSha256, results };
  const reviews = { kind: 'synthetic-selftest', freezeSha256: fixture.freezeSha256,
    reviewer: 'test-oracle', reviews: results.map(row => ({ seller: row.seller, caseId: row.caseId,
      outputHash: hashBytes(Buffer.from(row.output)), verdict: 'supported' })) };
  return { manifest, reviews };
}
function run(script, args = []) {
  return spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args],
    { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
}

test('frozen eight distinct prompts use the unchanged byte-bounded contract and balanced independent key', () => {
  assert.equal(fixture.cases.length, 8);
  assert.equal(new Set(fixture.cases.map(row => row.ticket)).size, 8);
  assert.deepEqual(THRESHOLDS, fixture.freeze.thresholds);
  for (const queue of ['billing', 'technical', 'account', 'review'])
    assert.equal([...labels.values()].filter(row => row.queue === queue).length, 2);
  for (const row of fixture.cases) {
    assert.equal(row.promptBytes, Buffer.byteLength(row.prompt, 'utf8'));
    assert(row.promptBytes <= 512);
    assert(row.prompt.endsWith('\nTicket: ' + row.ticket));
    assert.equal(row.promptSha256, hashBytes(Buffer.from(row.prompt)));
    assert(labels.get(row.id).basis.every(fact => row.ticket.includes(fact)));
  }
});

test('frozen bytes fail closed on a changed input or answer-key pin', async () => {
  for (const [entry, path] of [[fixture.freeze.inputs, 'inputs/tickets.json'],
    [fixture.freeze.answerKey, 'key/answer-key.json']]) {
    await assert.rejects(readFrozenBytes({ ...entry, sha256: '0'.repeat(64) }, path));
    await assert.rejects(readFrozenBytes({ ...entry, path: '../cases.json' }, path));
  }
});

test('prompt-only loading succeeds with answer-key reads actively denied', () => {
  const script = [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const original = fs.createReadStream;',
    "fs.createReadStream = (path, ...args) => { if (String(path).endsWith('/key/answer-key.json')) throw new Error('key must stay isolated'); return original(path, ...args); };",
    'syncBuiltinESMExports();',
    'const { loadInputs } = await import(' + JSON.stringify(new URL('./fixture.mjs', import.meta.url).href) + ');',
    'const value = await loadInputs(); console.log(JSON.stringify({ count: value.cases.length, freeze: value.freezeSha256 }));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), { count: 8, freeze: fixture.freezeSha256 });
});

test('normal CLI checks hashes; explicit export contains prompts without labels or key', () => {
  const normal = run('./fixture.mjs'), exported = run('./fixture.mjs', ['--export']);
  assert.equal(normal.status, 0); assert.equal(exported.status, 0);
  assert.equal(normal.stderr, ''); assert.equal(exported.stderr, '');
  const check = JSON.parse(normal.stdout), data = JSON.parse(exported.stdout);
  assert.equal(check.kind, 'offline-holdout-integrity');
  assert.equal(data.kind, 'offline-holdout-prompts-only');
  assert.equal(data.freezeSha256, fixture.freezeSha256);
  assert(data.cases.every(row => Object.keys(row).sort().join(',') === 'id,prompt,promptBytes,promptSha256'));
  assert(check.cases.every(row => !('prompt' in row)));
  assert(!exported.stdout.includes('"queue" :'));
  assert(!exported.stdout.includes('"labels"') && !exported.stdout.includes('"justification"'));
  assert.equal(run('./fixture.mjs', ['--unknown']).status, 64);
});

test('manufactured correct outputs remain pending without independent reasons, and never establish model execution', async () => {
  const { manifest } = manufactured();
  const report = await score(manifest);
  assert.equal(report.gate, 'pending');
  assert.equal(report.sellers[0].correctLabels, 8);
  assert.equal(report.sellers[0].reasonReview.pending, 8);
  assert.equal(report.sellers[0].reasonReview.zeroUnsupported, null);
  assert.equal(report.twoSellerComparison, 'insufficient-sellers');
  assert.equal(report.modelExecutionEstablished, false);
  assert.equal(report.workflowUtilityEstablished, false);
  assert.equal(report.demandEstablished, false);
});

test('two manufactured sellers and test oracles can validate mechanics only', async () => {
  const { manifest, reviews } = manufactured(['test-a', 'test-b']);
  const report = await score(manifest, reviews);
  assert.equal(report.gate, 'pass');
  assert.equal(report.twoSellerComparison, 'synthetic-selftest-only');
  assert.equal(report.reasonReviewProvenance, 'synthetic-test-oracle-not-human-evidence');
  assert(report.sellers.every(row => row.reasonReview.supported === 8));
});

test('missing, malformed and too many incorrect labels fail the frozen thresholds', async () => {
  const missing = manufactured(); missing.manifest.results.pop();
  assert.equal((await score(missing.manifest)).gate, 'fail');
  const malformed = manufactured(); malformed.manifest.results[0].output = 'JSON is unavailable';
  assert.equal((await score(malformed.manifest)).gate, 'fail');
  const wrong = manufactured();
  for (const row of wrong.manifest.results.slice(0, 2))
    row.output = JSON.stringify({ queue: 'review', reason: 'stated facts' });
  assert.equal((await score(wrong.manifest)).gate, 'fail');
});

test('both ambiguous cases must be review even when seven labels still match', async () => {
  const { manifest } = manufactured();
  const ambiguous = manifest.results.find(row => labels.get(row.caseId).ambiguous);
  ambiguous.output = JSON.stringify({ queue: 'billing', reason: 'stated facts' });
  const report = await score(manifest);
  assert.equal(report.sellers[0].correctLabels, 7);
  assert.equal(report.sellers[0].ambiguousCorrect, 1);
  assert.equal(report.gate, 'fail');
});

test('unsupported reasons fail and uncertainty remains pending without altering label scores', async () => {
  const unsupported = manufactured(); unsupported.reviews.reviews[0].verdict = 'unsupported';
  assert.equal((await score(unsupported.manifest, unsupported.reviews)).gate, 'fail');
  const uncertain = manufactured(); uncertain.reviews.reviews[0].verdict = 'uncertain';
  assert.equal((await score(uncertain.manifest, uncertain.reviews)).gate, 'pending');
});

test('changed output bytes, wrong freeze, unknown cases and duplicate rows refuse scoring', async () => {
  const changed = manufactured(); changed.manifest.results[0].output += ' ';
  await assert.rejects(score(changed.manifest, changed.reviews));
  const wrongFreeze = manufactured(); wrongFreeze.manifest.freezeSha256 = '0'.repeat(64);
  await assert.rejects(score(wrongFreeze.manifest));
  const wrongReviewFreeze = manufactured(); wrongReviewFreeze.reviews.freezeSha256 = '0'.repeat(64);
  await assert.rejects(score(wrongReviewFreeze.manifest, wrongReviewFreeze.reviews));
  const unknown = manufactured(); unknown.manifest.results[0].caseId = 'route-01';
  await assert.rejects(score(unknown.manifest));
  const duplicate = manufactured(); duplicate.manifest.results.push(duplicate.manifest.results[0]);
  await assert.rejects(score(duplicate.manifest));
});

test('candidate reason reviews require a separate declared reviewer, never a synthetic oracle', async () => {
  const { manifest, reviews } = manufactured();
  manifest.kind = 'candidate-outputs';
  await assert.rejects(score(manifest, reviews));
  reviews.kind = 'independent-reason-review';
  const report = await score(manifest, reviews);
  assert.equal(report.reasonReviewProvenance, 'declared-independent-not-authenticated');
  assert.equal(report.modelExecutionEstablished, false);
});

test('offline score CLI preserves input bytes, emits no raw content, and bounds files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'routing-holdout-selftest-'));
  try {
    const { manifest, reviews } = manufactured();
    const outputs = join(dir, 'outputs.json'), verdicts = join(dir, 'reviews.json');
    const outputBytes = Buffer.from(JSON.stringify(manifest)), reviewBytes = Buffer.from(JSON.stringify(reviews));
    await writeFile(outputs, outputBytes, { mode: 0o600 });
    await writeFile(verdicts, reviewBytes, { mode: 0o600 });
    const child = run('./score.mjs', ['--outputs', outputs, '--reviews', verdicts]);
    assert.equal(child.status, 0);
    assert.equal(child.stderr, '');
    assert.equal(JSON.parse(child.stdout).gate, 'pass');
    assert(!child.stdout.includes('"output":') && !child.stdout.includes('"ticket":') &&
      !child.stdout.includes('"basis":') && !child.stdout.includes('"queue":'));
    assert.deepEqual(await readBytes(outputs), outputBytes);
    assert.deepEqual(await readBytes(verdicts), reviewBytes);
    const pending = run('./score.mjs', ['--outputs', outputs]);
    assert.equal(pending.status, 3);
    await writeFile(outputs, Buffer.alloc(65537, 0x61));
    const oversized = run('./score.mjs', ['--outputs', outputs]);
    assert.equal(oversized.status, 2);
    assert.deepEqual(JSON.parse(oversized.stderr),
      { scope: 'offline-frozen-holdout-scoring-only', status: 'invalid-input' });
    assert.equal(run('./score.mjs').status, 64);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
