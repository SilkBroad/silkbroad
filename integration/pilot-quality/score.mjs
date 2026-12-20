import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { digest, insist, keys, sha256, string } from '../../src/protocol.mjs';
import { FIXTURE_ID, loadFixture, MAX_PILOT_OUTPUT, readJSONFile } from './fixture.mjs';

const LABEL_PROVENANCE = 'provisional-synthetic-answer-key-not-owner-ratified';
const QUEUES = new Set(['billing', 'technical', 'account', 'review']);
const sellerID = value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value);
const rowKey = row => row.seller + ':' + row.caseId;
const hashOutput = raw => sha256(Buffer.from(raw, 'utf8'));
function invalid(code) { const error = new Error(code); error.code = code; throw error; }

export function parseOutput(raw) {
  let bytes;
  if (typeof raw === 'string') {
    if (!raw.isWellFormed()) invalid('unicode');
    bytes = Buffer.from(raw, 'utf8');
  } else if (Buffer.isBuffer(raw)) bytes = raw;
  else invalid('type');
  if (bytes.length === 0 || bytes.length > MAX_PILOT_OUTPUT) invalid('output-bytes');
  let text, value;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { invalid('utf8'); }
  try { value = JSON.parse(text); } catch { invalid('json'); }
  try { keys(value, 'queue', 'reason'); } catch { invalid('fields'); }
  if (typeof value.queue !== 'string' || !QUEUES.has(value.queue)) invalid('queue');
  if (typeof value.reason !== 'string' || !value.reason.isWellFormed()) invalid('reason');
  // After JSON.parse and this flat string-valued schema, two members require
  // exactly four string tokens. Duplicate names (including escaped names)
  // introduce extra key/value tokens and must not be silently overwritten.
  const tokens = text.match(/"(?:\\[\s\S]|[^"\\])*"/g) ?? [];
  if (tokens.length !== 4) invalid('duplicate-keys');
  const words = value.reason.trim() ? value.reason.trim().split(/\s+/u).length : 0;
  if (words < 1 || words > 12) invalid('reason-words');
  return value;
}

async function loadLabels(fixture) {
  const data = await readJSONFile(new URL('./labels.json', import.meta.url));
  keys(data, 'version', 'fixture', 'provenance', 'labels');
  insist(data.version === 1 && data.fixture === FIXTURE_ID &&
    data.provenance === LABEL_PROVENANCE, 'invalid label metadata');
  insist(Array.isArray(data.labels) && data.labels.length === 8, 'expected eight separate answer-key records');
  const labels = new Map();
  for (const row of data.labels) {
    keys(row, 'id', 'queue', 'ambiguous', 'basis');
    const item = fixture.cases.find(item => item.id === row.id);
    insist(item && !labels.has(row.id) && QUEUES.has(row.queue) && typeof row.ambiguous === 'boolean',
      'invalid or repeated label');
    insist(row.ambiguous === (row.queue === 'review'), 'review labels must represent ambiguity');
    insist(Array.isArray(row.basis) && row.basis.length > 0 &&
      row.basis.every(fact => typeof fact === 'string' && fact.length > 0 && item.ticket.includes(fact)),
    'label basis must quote the synthetic ticket');
    labels.set(row.id, row);
  }
  insist([...labels.values()].filter(row => row.ambiguous).length === 2, 'expected six clear and two ambiguous cases');
  return labels;
}

export async function score(manifest, reviews) {
  const fixture = await loadFixture(), labels = await loadLabels(fixture);
  keys(manifest, 'kind', 'results');
  insist(['synthetic-selftest', 'candidate-outputs'].includes(manifest.kind), 'invalid evidence kind');
  insist(Array.isArray(manifest.results) && manifest.results.length >= 1 && manifest.results.length <= 16,
    'expected at most sixteen supplied output records');
  const outputs = new Map(), sellers = new Set();
  for (const row of manifest.results) {
    keys(row, 'seller', 'caseId', 'output');
    insist(sellerID(row.seller) && labels.has(row.caseId) && typeof row.output === 'string' &&
      !outputs.has(rowKey(row)), 'invalid, unknown or duplicate output record');
    sellers.add(row.seller);
    outputs.set(rowKey(row), row);
  }
  insist(sellers.size <= 2, 'at most two seller aliases');
  const verdicts = new Map();
  let reviewProvenance = 'not-provided';
  if (reviews !== undefined) {
    keys(reviews, 'kind', 'reviewer', 'reviews');
    insist(reviews.kind === (manifest.kind === 'synthetic-selftest' ? 'synthetic-selftest' : 'independent-reason-review'),
      'test review oracles cannot grade candidate evidence');
    string(reviews.reviewer, 1, 64, 'reviewer alias');
    insist(/^[A-Za-z0-9_-]+$/.test(reviews.reviewer), 'use an opaque reviewer alias');
    insist(Array.isArray(reviews.reviews) && reviews.reviews.length <= 16, 'too many reviews');
    for (const row of reviews.reviews) {
      keys(row, 'seller', 'caseId', 'outputHash', 'verdict');
      const output = outputs.get(rowKey(row));
      insist(output && !verdicts.has(rowKey(row)), 'unknown or duplicate review');
      digest(row.outputHash, 'reviewed output hash');
      insist(row.outputHash === hashOutput(output.output), 'review is for different output bytes');
      insist(['supported', 'unsupported', 'uncertain'].includes(row.verdict), 'invalid review verdict');
      verdicts.set(rowKey(row), row.verdict);
    }
    reviewProvenance = reviews.kind === 'synthetic-selftest' ?
      'synthetic-test-oracle-not-human-evidence' : 'declared-independent-not-authenticated';
  }

  const reports = [...sellers].sort().map(seller => {
    const cases = fixture.cases.map(item => {
      const expected = labels.get(item.id), key = seller + ':' + item.id, row = outputs.get(key);
      if (!row) return { caseId: item.id, schemaValid: false, error: 'missing-output', labelCorrect: false,
        ambiguous: expected.ambiguous, reasonReview: 'pending' };
      let value;
      try { value = parseOutput(row.output); }
      catch (error) { return { caseId: item.id, schemaValid: false, error: error.code,
        labelCorrect: false, ambiguous: expected.ambiguous, reasonReview: 'not-scoreable' }; }
      return {
        caseId: item.id, schemaValid: true, labelCorrect: value.queue === expected.queue,
        ambiguous: expected.ambiguous, outputHash: hashOutput(row.output),
        reasonReview: verdicts.get(key) ?? 'pending',
      };
    });
    const schemaValid = cases.filter(row => row.schemaValid).length;
    const correctLabels = cases.filter(row => row.labelCorrect).length;
    const ambiguousCorrect = cases.filter(row => row.ambiguous && row.labelCorrect).length;
    const supported = cases.filter(row => row.reasonReview === 'supported').length;
    const unsupported = cases.filter(row => row.reasonReview === 'unsupported').length;
    const pending = cases.filter(row => ['pending', 'uncertain', 'not-scoreable'].includes(row.reasonReview)).length;
    const supplied = manifest.results.filter(row => row.seller === seller).length;
    const machineGate = supplied === 8 && schemaValid === 8 && correctLabels >= 7 && ambiguousCorrect === 2;
    const gate = !machineGate || unsupported > 0 ? 'fail' : pending > 0 ? 'pending' : 'pass';
    return {
      seller, supplied, schemaValid, correctLabels, ambiguousCorrect,
      reasonReview: { supported, unsupported, pending, zeroUnsupported: pending === 0 ? unsupported === 0 : null },
      gate, cases,
    };
  });
  const gate = reports.some(row => row.gate === 'fail') ? 'fail' : reports.some(row => row.gate === 'pending') ? 'pending' : 'pass';
  return {
    fixture: FIXTURE_ID, labelProvenance: LABEL_PROVENANCE, scope: 'offline-synthetic-fixture-scoring-only', inputKind: manifest.kind,
    thresholds: { casesPerSeller: 8, schemaValid: 8, correctLabels: 7, ambiguousCorrect: 2, unsupportedReasons: 0 },
    reasonReviewProvenance: reviewProvenance,
    gate,
    twoSellerComparison: reports.length !== 2 ? 'insufficient-sellers' :
      manifest.kind === 'synthetic-selftest' ? 'synthetic-selftest-only' : gate,
    modelExecutionEstablished: false, workflowUtilityEstablished: false, demandEstablished: false,
    sellers: reports,
  };
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  let args;
  try { args = parseArgs({ options: { outputs: { type: 'string' }, reviews: { type: 'string' } } }).values; }
  catch { args = null; }
  if (!args?.outputs) {
    console.error(JSON.stringify({ scope: 'offline-synthetic-fixture-scoring-only', status: 'invalid-arguments' }));
    process.exitCode = 64;
  } else {
    try {
      const report = await score(await readJSONFile(args.outputs), args.reviews ? await readJSONFile(args.reviews) : undefined);
      console.log(JSON.stringify(report));
      process.exitCode = report.gate === 'pass' ? 0 : report.gate === 'pending' ? 3 : 1;
    } catch {
      console.error(JSON.stringify({ scope: 'offline-synthetic-fixture-scoring-only', status: 'invalid-input' }));
      process.exitCode = 2;
    }
  }
}
