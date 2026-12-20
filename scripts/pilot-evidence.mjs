#!/usr/bin/env node
// Read-only summary parser. A local PASS never authorizes a release.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const MAX_BYTES = 1024 * 1024;
const SCOPE = 'Scope: local fixtures, simulated credits and mock tokens only.';
const RESULTS = new Map([
  ['RESULT: COMPLETE - all four local evidence checks passed (exit 0)', 'COMPLETE'],
  ['RESULT: INCOMPLETE - required evidence passed; optional evidence missing (exit 2)', 'INCOMPLETE'],
  ['RESULT: FAILED (exit 1)', 'FAILED'],
]);

function emptyManifest(exitCode) {
  return {
    schema: 'silkbroad-pilot-evidence/v1',
    scope: 'local_rehearsal_only',
    assessment: 'no_go',
    source: {
      format: 'pilot-smoke/v1',
      observedExitCode: Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : null,
      reportedNodeVersion: null,
      reportedCheckout: null,
      workingTree: 'not_reported',
    },
    harness: {
      reportedResult: null,
      summaryConsistent: false,
      required: { nodeSuite: 'NOT_REPORTED', twoPeerMockTrade: 'NOT_REPORTED' },
      optional: { realCpuModel: 'NOT_REPORTED', mockSettlement: 'NOT_REPORTED' },
    },
    acceptance: {
      localPeers: 'no_go',
      realCpuModel: 'no_go',
      mockSettlement: 'no_go',
      crossHost: 'incomplete',
      publicNetwork: 'no_go',
      release: 'no_go',
    },
    reasons: [],
    limits: ['reported_evidence_only', 'cross_host_unverified', 'network_syscalls_unverified', 'release_not_authorized'],
  };
}

function localGate(...statuses) {
  if (statuses.includes('FAIL')) return 'no_go';
  return statuses.every(status => status === 'PASS') ? 'pass' : 'incomplete';
}

// Only fixed enums, version numbers and a hexadecimal revision leave this function.
export function parseEvidence(text, exitCode) {
  const out = emptyManifest(exitCode);
  const reject = reason => { out.reasons.push(reason); return out; };
  if (out.source.observedExitCode === null) return reject('invalid_exit_code');
  if (typeof text !== 'string' || text.includes('\0') || text.replaceAll('\r\n', '').includes('\r')) {
    return reject('invalid_input');
  }
  if (Buffer.byteLength(text) > MAX_BYTES) return reject('input_too_large');
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  while (lines.at(-1) === '') lines.pop();
  const headers = lines.filter(line => line === 'SilkBroad local pilot evidence').length;
  if (headers !== 1) return reject(headers ? 'multiple_runs' : 'missing_run_header');
  const one = pattern => {
    const matches = lines.map(line => line.match(pattern)).filter(Boolean);
    return matches.length === 1 ? matches[0][1] : null;
  };
  out.source.reportedNodeVersion = one(/^Node: (v[0-9]+\.[0-9]+\.[0-9]+)$/);
  out.source.reportedCheckout = one(/^Checkout: ([a-f0-9]{40})$/);
  if (lines.includes('Checkout has local changes; this run describes the working tree.')) {
    out.source.workingTree = 'dirty';
  }
  // Foundry may attempt submodule installation even with --offline.
  const dependencyActivity = lines.some(line =>
    /^(Missing dependencies found\. Installing now\.\.\.|Cloning into |Blocked Git network\/dependency operation)/.test(line));
  const counts = [
    lines.filter(line => line === 'Required evidence:').length,
    lines.filter(line => line === 'Optional evidence:').length,
    lines.filter(line => line.startsWith('RESULT:')).length,
  ];
  if (counts.some(count => count > 1)) return reject('ambiguous_summary');
  if (counts.some(count => count !== 1)) return reject('missing_summary');
  const footer = lines.slice(lines.indexOf('Required evidence:'));
  const patterns = [
    /^Required evidence:$/,
    /^  Node suite: (PASS|FAIL)$/,
    /^  Two-peer mock trade: (PASS|FAIL)$/,
    /^Optional evidence:$/,
    /^  Pinned local real model: (PASS|FAIL|SKIP)$/,
    /^  Isolated Anvil: (PASS|FAIL|SKIP)$/,
  ];
  if (footer.length !== 8 || !patterns.every((pattern, i) => pattern.test(footer[i])) ||
      footer[6] !== SCOPE || !RESULTS.has(footer[7])) return reject('invalid_summary');
  const status = i => footer[i].slice(footer[i].lastIndexOf(': ') + 2);
  const node = status(1), peers = status(2), model = status(4), settlement = status(5);
  out.harness.required = { nodeSuite: node, twoPeerMockTrade: peers };
  out.harness.optional = { realCpuModel: model, mockSettlement: settlement };
  const result = RESULTS.get(footer[7]);
  out.harness.reportedResult = result;
  const all = [node, peers, model, settlement];
  const expected = all.includes('FAIL') ? 'FAILED' : all.includes('SKIP') ? 'INCOMPLETE' : 'COMPLETE';
  if (result !== expected) out.reasons.push('result_status_mismatch');
  const expectedExit = { COMPLETE: 0, FAILED: 1, INCOMPLETE: 2 }[result];
  if (exitCode !== expectedExit) out.reasons.push('exit_code_mismatch');
  if (dependencyActivity) out.reasons.push('forbidden_dependency_activity');
  if (out.reasons.length) return out;
  out.harness.summaryConsistent = true;
  out.acceptance.localPeers = localGate(node, peers);
  out.acceptance.realCpuModel = localGate(model);
  out.acceptance.mockSettlement = localGate(settlement);
  if (result === 'COMPLETE') out.assessment = 'pass';
  if (result === 'INCOMPLETE') {
    out.assessment = 'incomplete';
    out.reasons.push('optional_evidence_missing');
  }
  if (result === 'FAILED') out.reasons.push('failure_reported');
  return out;
}

async function selfTest() {
  const { default: assert } = await import('node:assert/strict');
  const fixture = (node = 'PASS', peer = 'PASS', model = 'PASS', evm = 'PASS', result = 'COMPLETE') =>
    ['SilkBroad local pilot evidence', 'Node: v24.22.3', 'Checkout: ' + 'a'.repeat(40),
      'Checkout has local changes; this run describes the working tree.',
      'Independent seller: SECRET_KEY', 'Verified streamed chunks: SECRET_PROMPT', 'TOKEN=SECRET_ENV',
      'Required evidence:', '  Node suite: ' + node, '  Two-peer mock trade: ' + peer,
      'Optional evidence:', '  Pinned local real model: ' + model, '  Isolated Anvil: ' + evm,
      SCOPE, [...RESULTS].find(([, value]) => value === result)[0], ''].join('\n');
  const complete = fixture();
  const cases = [
    [complete, 0, 'pass'],
    [complete.replaceAll('\n', '\r\n'), 0, 'pass'],
    [fixture('PASS', 'PASS', 'SKIP', 'SKIP', 'INCOMPLETE'), 2, 'incomplete'],
    [fixture('PASS', 'PASS', 'PASS', 'SKIP', 'INCOMPLETE'), 2, 'incomplete'],
    [fixture('PASS', 'PASS', 'FAIL', 'SKIP', 'FAILED'), 1, 'no_go'],
    [fixture('FAIL', 'PASS', 'SKIP', 'SKIP', 'FAILED'), 1, 'no_go'],
    [complete, 2, 'no_go'],
    [complete, 143, 'no_go'],
    [complete, undefined, 'no_go'],
    [fixture('PASS', 'PASS', 'SKIP', 'SKIP'), 0, 'no_go'],
    [complete.replace('Isolated Anvil: PASS', 'Isolated Anvil: UNKNOWN'), 0, 'no_go'],
    [complete.slice(0, complete.indexOf('RESULT:')), 0, 'no_go'],
    [complete + complete, 0, 'no_go'],
    [complete + 'SECRET_TRAILING\n', 0, 'no_go'],
    [complete.replace(SCOPE, 'Scope: production approved'), 0, 'no_go'],
    [complete.replace('Required evidence:', 'Required evidence:\nRequired evidence:'), 0, 'no_go'],
    [complete.replace('Node: v24.22.3', 'Cloning into SECRET_PATH'), 0, 'no_go'],
    ['FAIL prerequisite: SECRET_PATH\n', 1, 'no_go'],
    [complete + '\0', 0, 'no_go'],
    ['x'.repeat(MAX_BYTES + 1), 0, 'no_go'],
  ];
  for (const [text, code, expected] of cases) {
    const parsed = parseEvidence(text, code);
    assert.equal(parsed.assessment, expected);
    assert.equal(parsed.acceptance.release, 'no_go');
    assert.equal(parsed.acceptance.publicNetwork, 'no_go');
    assert.equal(parsed.acceptance.crossHost, 'incomplete');
    assert.ok(!JSON.stringify(parsed).includes('SECRET'));
  }
  const mixed = parseEvidence(fixture('PASS', 'PASS', 'FAIL', 'PASS', 'FAILED'), 1);
  assert.equal(mixed.harness.summaryConsistent, true);
  assert.equal(mixed.acceptance.localPeers, 'pass');
  assert.equal(mixed.acceptance.realCpuModel, 'no_go');
  assert.equal(mixed.acceptance.mockSettlement, 'pass');
  console.log(JSON.stringify({ selfTest: 'pass', cases: cases.length + 1, runtimeEvidence: false }));
}

const USAGE = 'Usage: node scripts/pilot-evidence.mjs --exit-code N < smoke.log\n' +
  '       node scripts/pilot-evidence.mjs --self-test\n' +
  'Exit: 0 complete local evidence; 2 incomplete; 1 failed/invalid; 64 usage. Release stays no-go.\n';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') { process.stdout.write(USAGE); return; }
  if (args.length === 1 && args[0] === '--self-test') { await selfTest(); return; }
  if (args.length !== 2 || args[0] !== '--exit-code' || !/^(0|[1-9][0-9]{0,2})$/.test(args[1]) ||
      Number(args[1]) > 255) { process.stderr.write(USAGE); process.exitCode = 64; return; }
  const code = Number(args[1]);
  const chunks = [];
  let size = 0, parsed;
  try {
    for await (const bytes of process.stdin) {
      size += bytes.length;
      if (size > MAX_BYTES) { parsed = emptyManifest(code); parsed.reasons.push('input_too_large'); break; }
      chunks.push(bytes);
    }
    if (!parsed) parsed = parseEvidence(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), code);
  } catch {
    parsed = emptyManifest(code);
    parsed.reasons.push('invalid_input');
  }
  process.stdout.write(JSON.stringify(parsed, null, 2) + '\n');
  process.exitCode = { pass: 0, incomplete: 2, no_go: 1 }[parsed.assessment];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
