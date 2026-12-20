import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { buildPrompt, INSTRUCTIONS, MAX_FILE_BYTES, MAX_PILOT_OUTPUT } from '../fixture.mjs';
import { MAX_PROMPT } from '../../../src/inference.mjs';
import { insist, keys, digest } from '../../../src/protocol.mjs';

export const FIXTURE_ID = 'support-routing-private-holdout-v1';
export const SOURCE_REVISION = '65c01a81c53401a610c13e8215ced8756c9fcf70';
export const THRESHOLDS = Object.freeze({
  casesPerSeller: 8, schemaValid: 8, correctLabels: 7, ambiguousCorrect: 2, unsupportedReasons: 0,
});
const ROOT = new URL('./', import.meta.url);
const DEPENDENCIES = ['../fixture.mjs', '../score.mjs', '../../../src/inference.mjs'];
// src/protocol.mjs is no longer pinned: the wire protocol must evolve (e.g. peers beyond loopback, #12).
export const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');

export async function readBytes(path) {
  let size = 0;
  const chunks = [];
  for await (const bytes of createReadStream(path)) {
    size += bytes.length;
    insist(size <= MAX_FILE_BYTES, 'offline file exceeds limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
export const decodeJSON = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
export async function readJSON(path) { return decodeJSON(await readBytes(path)); }

export async function readFrozenBytes(entry, expectedPath) {
  keys(entry, 'path', 'bytes', 'sha256');
  insist(entry.path === expectedPath && Number.isSafeInteger(entry.bytes) &&
    entry.bytes > 0 && entry.bytes <= MAX_FILE_BYTES, 'invalid frozen file');
  digest(entry.sha256, 'frozen file hash');
  const bytes = await readBytes(new URL(expectedPath, ROOT));
  insist(bytes.length === entry.bytes && hashBytes(bytes) === entry.sha256, 'frozen file mismatch');
  return bytes;
}

export async function loadInputs() {
  const raw = await readBytes(new URL('freeze.json', ROOT)), freeze = decodeJSON(raw);
  keys(freeze, 'version', 'fixture', 'sourceRevision', 'createdAt', 'authorship',
    'thresholds', 'limits', 'instructionsSha256', 'inputs', 'answerKey', 'dependencies', 'prompts');
  insist(freeze.version === 1 && freeze.fixture === FIXTURE_ID &&
    freeze.sourceRevision === SOURCE_REVISION &&
    freeze.authorship === 'fresh-synthetic-authored-before-candidate-outputs-or-runner-tuning',
  'invalid freeze metadata');
  insist(typeof freeze.createdAt === 'string' && Number.isFinite(Date.parse(freeze.createdAt)), 'invalid freeze time');
  keys(freeze.thresholds, ...Object.keys(THRESHOLDS));
  insist(Object.entries(THRESHOLDS).every(([k, v]) => freeze.thresholds[k] === v), 'changed thresholds');
  keys(freeze.limits, 'promptBytes', 'outputBytes');
  insist(MAX_PROMPT === 512 && MAX_PILOT_OUTPUT === 256 &&
    freeze.limits.promptBytes === MAX_PROMPT && freeze.limits.outputBytes === MAX_PILOT_OUTPUT &&
    freeze.instructionsSha256 === hashBytes(Buffer.from(INSTRUCTIONS)), 'changed prompt contract');
  insist(Array.isArray(freeze.dependencies) && freeze.dependencies.length === DEPENDENCIES.length,
    'invalid dependency pins');
  for (let i = 0; i < DEPENDENCIES.length; i++)
    await readFrozenBytes(freeze.dependencies[i], DEPENDENCIES[i]);
  // This path never opens the answer key. Its separately frozen descriptor is for the scorer.
  const data = decodeJSON(await readFrozenBytes(freeze.inputs, 'inputs/tickets.json'));
  keys(data, 'version', 'fixture', 'source', 'cases');
  insist(data.version === 1 && data.fixture === FIXTURE_ID &&
    data.source === 'authored-synthetic-no-customer-data' &&
    Array.isArray(data.cases) && data.cases.length === 8, 'invalid holdout inputs');
  insist(Array.isArray(freeze.prompts) && freeze.prompts.length === 8, 'invalid prompt pins');
  const ids = new Set(), tickets = new Set();
  const cases = data.cases.map((row, index) => {
    keys(row, 'id', 'ticket');
    insist(/^holdout-0[1-8]$/.test(row.id) && !ids.has(row.id) &&
      !tickets.has(row.ticket), 'invalid or repeated case');
    ids.add(row.id); tickets.add(row.ticket);
    const prompt = buildPrompt(row.ticket), pin = freeze.prompts[index];
    const promptBytes = Buffer.byteLength(prompt), promptSha256 = hashBytes(Buffer.from(prompt));
    keys(pin, 'id', 'bytes', 'sha256');
    insist(pin.id === row.id && pin.bytes === promptBytes && pin.sha256 === promptSha256,
      'frozen prompt mismatch');
    return { ...row, prompt, promptBytes, promptSha256 };
  });
  return { fixture: FIXTURE_ID, freezeSha256: hashBytes(raw), freeze, cases };
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--export')) {
    console.error(JSON.stringify({ status: 'invalid-arguments', modelInvoked: false }));
    process.exitCode = 64;
  } else {
    try {
      const value = await loadInputs(), includePrompt = process.argv[2] === '--export';
      console.log(JSON.stringify({
        kind: includePrompt ? 'offline-holdout-prompts-only' : 'offline-holdout-integrity',
        fixture: value.fixture, freezeSha256: value.freezeSha256, modelInvoked: false,
        cases: value.cases.map(({ id, prompt, promptBytes, promptSha256 }) =>
          ({ id, ...(includePrompt ? { prompt } : {}), promptBytes, promptSha256 })),
      }));
    } catch {
      console.error(JSON.stringify({ status: 'invalid-holdout', modelInvoked: false }));
      process.exitCode = 2;
    }
  }
}
