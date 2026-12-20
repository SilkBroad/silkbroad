import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseOutput } from '../score.mjs';
import { insist, keys, digest, string } from '../../../src/protocol.mjs';
import { FIXTURE_ID, THRESHOLDS, loadInputs, readFrozenBytes, decodeJSON, readJSON, hashBytes } from './fixture.mjs';

const PROVENANCE = 'independently-authored-before-candidate-outputs-not-owner-ratified';
const QUEUES = ['billing', 'technical', 'account', 'review'];
const rowKey = row => row.seller + ':' + row.caseId;
const hashOutput = raw => hashBytes(Buffer.from(raw, 'utf8'));
const sellerID = value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value);

export async function loadKey(fixture) {
  const data = decodeJSON(await readFrozenBytes(fixture.freeze.answerKey, 'key/answer-key.json'));
  keys(data, 'version', 'fixture', 'provenance', 'rubric', 'labels');
  insist(data.version === 1 && data.fixture === FIXTURE_ID && data.provenance === PROVENANCE,
    'invalid key metadata');
  keys(data.rubric, ...QUEUES);
  for (const queue of QUEUES) string(data.rubric[queue], 1, 512, 'rubric');
  insist(Array.isArray(data.labels) && data.labels.length === 8, 'invalid key size');
  const labels = new Map();
  for (const row of data.labels) {
    keys(row, 'id', 'queue', 'ambiguous', 'basis', 'justification');
    const item = fixture.cases.find(item => item.id === row.id);
    insist(item && !labels.has(row.id) && QUEUES.includes(row.queue) &&
      typeof row.ambiguous === 'boolean' && row.ambiguous === (row.queue === 'review'),
    'invalid key row');
    insist(Array.isArray(row.basis) && row.basis.length > 0 &&
      row.basis.every(fact => typeof fact === 'string' && fact.length > 0 && item.ticket.includes(fact)),
    'key basis must quote the ticket');
    string(row.justification, 1, 512, 'independent justification');
    labels.set(row.id, row);
  }
  insist(QUEUES.every(queue => [...labels.values()].filter(row => row.queue === queue).length === 2),
    'expected six balanced clear cases and two ambiguous cases');
  return labels;
}

export async function score(manifest, reviews) {
  const fixture = await loadInputs(), labels = await loadKey(fixture);
  keys(manifest, 'kind', 'freezeSha256', 'results');
  insist(['synthetic-selftest', 'candidate-outputs'].includes(manifest.kind) &&
    manifest.freezeSha256 === fixture.freezeSha256, 'wrong evidence kind or freeze');
  insist(Array.isArray(manifest.results) && manifest.results.length >= 1 && manifest.results.length <= 16,
    'expected one to sixteen supplied rows');
  const outputs = new Map(), sellers = new Set();
  for (const row of manifest.results) {
    keys(row, 'seller', 'caseId', 'output');
    insist(sellerID(row.seller) && labels.has(row.caseId) && typeof row.output === 'string' &&
      !outputs.has(rowKey(row)), 'invalid output row');
    outputs.set(rowKey(row), row); sellers.add(row.seller);
  }
  insist(sellers.size <= 2, 'at most two sellers');
  const verdicts = new Map();
  let reviewProvenance = 'not-provided';
  if (reviews !== undefined) {
    keys(reviews, 'kind', 'freezeSha256', 'reviewer', 'reviews');
    insist(reviews.kind === (manifest.kind === 'synthetic-selftest' ?
      'synthetic-selftest' : 'independent-reason-review') &&
      reviews.freezeSha256 === fixture.freezeSha256, 'wrong review kind or freeze');
    string(reviews.reviewer, 1, 64, 'reviewer alias');
    insist(/^[A-Za-z0-9_-]+$/.test(reviews.reviewer) &&
      Array.isArray(reviews.reviews) && reviews.reviews.length <= 16, 'invalid reviews');
    for (const row of reviews.reviews) {
      keys(row, 'seller', 'caseId', 'outputHash', 'verdict');
      const output = outputs.get(rowKey(row));
      insist(sellerID(row.seller) && labels.has(row.caseId) && output &&
        !verdicts.has(rowKey(row)), 'unknown or duplicate review');
      digest(row.outputHash, 'reviewed output hash');
      insist(row.outputHash === hashOutput(output.output) &&
        ['supported', 'unsupported', 'uncertain'].includes(row.verdict), 'wrong output or verdict');
      verdicts.set(rowKey(row), row.verdict);
    }
    reviewProvenance = manifest.kind === 'synthetic-selftest' ?
      'synthetic-test-oracle-not-human-evidence' : 'declared-independent-not-authenticated';
  }
  const reports = [...sellers].sort().map(seller => {
    const cases = fixture.cases.map(item => {
      const expected = labels.get(item.id), k = seller + ':' + item.id, row = outputs.get(k);
      if (!row) return { caseId: item.id, schemaValid: false, error: 'missing-output',
        labelCorrect: false, ambiguous: expected.ambiguous, reasonReview: 'pending' };
      let parsed;
      try { parsed = parseOutput(row.output); }
      catch (error) { return { caseId: item.id, schemaValid: false, error: error.code,
        labelCorrect: false, ambiguous: expected.ambiguous, reasonReview: 'not-scoreable' }; }
      return { caseId: item.id, schemaValid: true, labelCorrect: parsed.queue === expected.queue,
        ambiguous: expected.ambiguous, outputHash: hashOutput(row.output),
        reasonReview: verdicts.get(k) ?? 'pending' };
    });
    const supplied = manifest.results.filter(row => row.seller === seller).length;
    const schemaValid = cases.filter(row => row.schemaValid).length;
    const correctLabels = cases.filter(row => row.labelCorrect).length;
    const ambiguousCorrect = cases.filter(row => row.ambiguous && row.labelCorrect).length;
    const supported = cases.filter(row => row.reasonReview === 'supported').length;
    const unsupported = cases.filter(row => row.reasonReview === 'unsupported').length;
    const pending = cases.filter(row => ['pending', 'uncertain', 'not-scoreable'].includes(row.reasonReview)).length;
    const machineGate = supplied === 8 && schemaValid === 8 && correctLabels >= 7 && ambiguousCorrect === 2;
    return { seller, supplied, schemaValid, correctLabels, ambiguousCorrect,
      reasonReview: { supported, unsupported, pending, zeroUnsupported: pending === 0 ? unsupported === 0 : null },
      gate: !machineGate || unsupported > 0 ? 'fail' : pending > 0 ? 'pending' : 'pass', cases };
  });
  const gate = reports.some(row => row.gate === 'fail') ? 'fail' :
    reports.some(row => row.gate === 'pending') ? 'pending' : 'pass';
  return { fixture: FIXTURE_ID, freezeSha256: fixture.freezeSha256, labelProvenance: PROVENANCE,
    scope: 'offline-frozen-holdout-scoring-only', inputKind: manifest.kind, thresholds: THRESHOLDS,
    reasonReviewProvenance: reviewProvenance, gate,
    twoSellerComparison: reports.length !== 2 ? 'insufficient-sellers' :
      manifest.kind === 'synthetic-selftest' ? 'synthetic-selftest-only' : gate,
    modelExecutionEstablished: false, workflowUtilityEstablished: false, demandEstablished: false,
    sellers: reports };
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  let args;
  try { args = parseArgs({ options: { outputs: { type: 'string' }, reviews: { type: 'string' } } }).values; }
  catch { args = null; }
  if (!args?.outputs) {
    console.error(JSON.stringify({ scope: 'offline-frozen-holdout-scoring-only', status: 'invalid-arguments' }));
    process.exitCode = 64;
  } else {
    try {
      const report = await score(await readJSON(args.outputs), args.reviews ? await readJSON(args.reviews) : undefined);
      console.log(JSON.stringify(report));
      process.exitCode = report.gate === 'pass' ? 0 : report.gate === 'pending' ? 3 : 1;
    } catch {
      console.error(JSON.stringify({ scope: 'offline-frozen-holdout-scoring-only', status: 'invalid-input' }));
      process.exitCode = 2;
    }
  }
}
