import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonical, sha256 } from '../../src/protocol.mjs';
import { checkNetworkEvidence, POLICY_LIMIT, OBSERVATION_LIMIT } from '../../scripts/settlement-network-preflight.mjs';

const invoke = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/settlement-network-preflight.mjs', import.meta.url));
const hash = n => n.repeat(64), blockHash = n => '0x' + hash(n), addr = n => '0x' + n.repeat(40);
const codePin = hex => ({ bytes: (hex.length - 2) / 2, sha256: sha256(Buffer.from(hex.slice(2), 'hex')) });
// Every address/hash below is deliberately synthetic; none is a live deployment pin.
function fixture() {
  const anchor = { number: '0x20', hash: blockHash('a') };
  const provenance = () => ({
    source: { repository: 'synthetic/contract-fixtures', revision: 'f'.repeat(40), path: 'contracts/Fixture.sol' },
    build: { compilerVersion: '0.8.28+synthetic', settingsSha256: hash('b'),
      artifactSha256: hash('c'), immutablesSha256: hash('d') },
    creation: { transactionHash: blockHash('e'), block: { number: '0x10', hash: blockHash('f') },
      constructorSha256: hash('1') },
  });
  const domain = owner => ({ name: 'Synthetic Test Domain', version: '1', chainId: '84532',
    verifyingContract: owner, separator: blockHash('2') });
  const direct = () => ({ kind: 'direct', provenance: provenance(), proxy: null });
  const policy = { schemaVersion: 1, chainId: '84532', anchor, contracts: {
    settlement: { address: addr('1'), runtime: codePin('0x6001'),
      deployment: direct(), domain: domain(addr('1')) },
    collector: { address: addr('2'), runtime: codePin('0x6002'),
      deployment: direct(), settlement: addr('1') },
    token: { address: addr('3'), runtime: codePin('0x6003'), decimals: 6,
      domain: domain(addr('3')), deployment: { kind: 'proxy', provenance: provenance(), proxy: {
        layout: 'custom', layoutSha256: hash('6'), admin: addr('4'), beacon: null,
        implementation: { address: addr('5'), runtime: codePin('0x6004'), provenance: provenance() },
      } } },
  } };
  const observations = { schemaVersion: 1, chainId: policy.chainId, block: structuredClone(anchor),
    canonicalBlock: structuredClone(anchor), contracts: structuredClone(policy.contracts) };
  for (const [role, hex] of [['settlement', '0x6001'], ['collector', '0x6002'], ['token', '0x6003']]) {
    observations.contracts[role].at = structuredClone(anchor);
    observations.contracts[role].runtime.hex = hex;
  }
  observations.contracts.token.deployment.proxy.implementation.runtime.hex = '0x6004';
  return { policy, observations };
}
function rejected(mutate, pattern) {
  const { policy, observations } = fixture();
  mutate(policy, observations);
  assert.throws(() => checkNetworkEvidence(policy, observations), pattern);
}
async function withFiles(action) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-offline-evidence-'));
  const { policy, observations } = fixture(), p = join(dir, 'policy.json'), o = join(dir, 'observations.json');
  try {
    await writeFile(p, canonical(policy)); await writeFile(o, canonical(observations));
    await action({ dir, p, o, policy, observations });
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const cli = (...args) => invoke(process.execPath, [script, ...args], {
  env: { PATH: process.env.PATH }, timeout: 6000, maxBuffer: 32768,
});
async function cliReject(args, pattern = /offline preflight rejected/) {
  await assert.rejects(cli(...args), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '', 'rejection must not emit a consistency report');
    assert.match(error.stderr, pattern);
    return true;
  });
}

test('complete synthetic direct/proxy evidence reports only offline consistency and leaves inputs unchanged', async () => {
  await withFiles(async ({ p, o, policy, observations }) => {
    const before = canonical({ policy, observations });
    const report = JSON.parse((await cli('--policy', p, '--observations', o)).stdout);
    assert.equal(report.status, 'consistent');
    assert.equal(report.scope, 'offline-evidence-consistency-only');
    assert.equal(report.operationAuthorized, false);
    assert.equal(report.networkVerified, false);
    assert.equal(report.contractsCompared, 3);
    assert.equal(report.policySha256, sha256(await readFile(p)));
    assert.equal(report.observationsSha256, sha256(await readFile(o)));
    assert.equal(canonical({ policy, observations }), before);
    assert.equal((await readFile(p)).toString(), canonical(policy));
    assert.equal((await readFile(o)).toString(), canonical(observations));
  });
});

test('chain IDs require exact canonical strings and observations cannot change the expected network', () => {
  for (const bad of ['8453', '084532', '0x14a34', 84532, '0', '-1', null]) {
    rejected((_p, o) => { o.chainId = bad; }, /chainId/);
  }
  rejected(p => { delete p.chainId; }, /policy/);
  rejected((p, o) => { p.chainId = o.chainId = (1n << 256n).toString(); }, /chainId/);
});

test('every observation and canonical lookup must use the exact pinned block number and hash', () => {
  rejected((_p, o) => { o.block.hash = blockHash('b'); }, /anchor/);
  rejected((_p, o) => { o.canonicalBlock.hash = blockHash('b'); }, /canonical lookup/);
  rejected((_p, o) => { o.contracts.token.at.number = '0x21'; }, /observation block/);
  rejected((_p, o) => { o.contracts.collector.at.hash = blockHash('b'); }, /observation block/);
  rejected((_p, o) => { o.block.number = '0x020'; }, /block number/);
  rejected((_p, o) => { o.canonicalBlock.hash = blockHash('0'); }, /nonzero/);
});

test('runtime hashes and byte counts must be positive, nonempty and match independent pins', () => {
  rejected((_p, o) => { o.contracts.token.runtime.sha256 = hash('8'); }, /token/);
  rejected((_p, o) => { o.contracts.token.runtime.hex = '0x6009'; }, /SHA-256/);
  rejected((_p, o) => { o.contracts.token.runtime.hex = '0x'; }, /nonempty hex/);
  rejected((_p, o) => { delete o.contracts.token.deployment.proxy.implementation.runtime.hex; }, /missing/);
  for (const bad of [hash('0'), sha256(Buffer.alloc(0)), 'UNKNOWN', null]) {
    rejected((p, o) => { p.contracts.settlement.runtime.sha256 = o.contracts.settlement.runtime.sha256 = bad; }, /hash/);
  }
  for (const bad of [0, -1, '128', 1.5, 65537]) {
    rejected((p, o) => { p.contracts.settlement.runtime.bytes = o.contracts.settlement.runtime.bytes = bad; }, /byte length/);
  }
});

test('token decimals and both domains must be explicit, internally bound and equal to policy', () => {
  rejected((_p, o) => { o.contracts.token.decimals = 18; }, /token/);
  rejected((p, o) => { p.contracts.token.decimals = o.contracts.token.decimals = '6'; }, /decimals/);
  rejected((_p, o) => { o.contracts.token.domain.version = '2'; }, /token/);
  rejected((p, o) => { p.contracts.token.domain.name = o.contracts.token.domain.name = 'UNKNOWN'; }, /explicit value/);
  rejected((p, o) => { p.contracts.token.domain.chainId = o.contracts.token.domain.chainId = '8453'; }, /wrong chain/);
  rejected((p, o) => { p.contracts.token.domain.verifyingContract = o.contracts.token.domain.verifyingContract = addr('9'); }, /verifying contract/);
  rejected((_p, o) => { o.contracts.settlement.domain.separator = blockHash('9'); }, /settlement/);
});

test('deployment descriptors reject missing build/source/constructor evidence and impossible creation blocks', () => {
  for (const field of ['source', 'build', 'creation']) {
    rejected((p, o) => {
      delete p.contracts.collector.deployment.provenance[field];
      delete o.contracts.collector.deployment.provenance[field];
    }, /missing/);
  }
  rejected((p, o) => {
    delete p.contracts.collector.deployment.provenance.build.immutablesSha256;
    delete o.contracts.collector.deployment.provenance.build.immutablesSha256;
  }, /missing/);
  rejected((p, o) => {
    p.contracts.collector.deployment.provenance.creation.block.number = '0x21';
    o.contracts.collector.deployment.provenance.creation.block.number = '0x21';
  }, /after observation/);
  rejected((p, o) => {
    p.contracts.collector.deployment.provenance.source.revision = 'unknown';
    o.contracts.collector.deployment.provenance.source.revision = 'unknown';
  }, /revision/);
  rejected((p, o) => {
    p.contracts.collector.deployment.provenance.creation.constructorSha256 = null;
    o.contracts.collector.deployment.provenance.creation.constructorSha256 = null;
  }, /hash/);
});

test('proxy resolution and collector linkage are explicit; unsupported or inconclusive descriptors fail closed', () => {
  rejected((p, o) => { p.contracts.token.deployment.kind = o.contracts.token.deployment.kind = 'unknown'; }, /unresolved/);
  rejected((p, o) => { p.contracts.settlement.deployment.proxy = o.contracts.settlement.deployment.proxy = {}; }, /explicit null/);
  rejected((p, o) => { p.contracts.token.deployment.proxy = o.contracts.token.deployment.proxy = null; }, /missing/);
  rejected((p, o) => { p.contracts.token.deployment.proxy.beacon = o.contracts.token.deployment.proxy.beacon = addr('6'); }, /unsupported/);
  rejected((p, o) => { p.contracts.token.deployment.proxy.implementation.address =
    o.contracts.token.deployment.proxy.implementation.address = addr('3'); }, /self-referential/);
  rejected((p, o) => { p.contracts.token.deployment.proxy.implementation.runtime.sha256 =
    o.contracts.token.deployment.proxy.implementation.runtime.sha256 = hash('0'); }, /nonzero/);
  rejected((p, o) => { p.contracts.collector.settlement = o.contracts.collector.settlement = addr('9'); }, /binding/);
  rejected((p, o) => {
    p.contracts.token.address = o.contracts.token.address = addr('1');
    p.contracts.token.domain.verifyingContract = o.contracts.token.domain.verifyingContract = addr('1');
  }, /distinct addresses/);
});

test('unknown fields and synthetic secret-like markers are rejected without echoing input values', async () => {
  await withFiles(async ({ p, o, observations }) => {
    observations.credential = 'SYNTHETIC-DO-NOT-ECHO';
    await writeFile(o, canonical(observations));
    await assert.rejects(cli('--policy', p, '--observations', o), error => {
      assert.equal(error.code, 1); assert.equal(error.stdout, '');
      assert.ok(!error.stderr.includes('SYNTHETIC-DO-NOT-ECHO'));
      return true;
    });
    await cliReject(['--policy', p, '--observations', o, '--rpc-url', 'SYNTHETIC-DO-NOT-ECHO'], /invalid arguments/);
  });
});

test('CLI rejects oversized, invalid UTF-8, noncanonical and duplicate-field input with no report', async () => {
  await withFiles(async ({ p, o, policy, observations }) => {
    for (const raw of [Buffer.alloc(OBSERVATION_LIMIT + 1, 32), Buffer.from([255]),
      Buffer.from(JSON.stringify(observations, null, 2)), Buffer.from('{"schemaVersion":1,"schemaVersion":1}')]) {
      await writeFile(o, raw);
      await cliReject(['--policy', p, '--observations', o]);
    }
    await writeFile(o, canonical(observations));
    await writeFile(p, Buffer.alloc(POLICY_LIMIT + 1, 32));
    await cliReject(['--policy', p, '--observations', o], /bounded/);
    await writeFile(p, canonical(policy));
    await cliReject(['--policy', p], /expected --policy/);
    await cliReject(['--policy', p, '--observations', p], /separate files/);
  });
});

test('only separate regular files are read; directories, symlinks and shared inodes are refused', async () => {
  await withFiles(async ({ dir, p, o }) => {
    await cliReject(['--policy', dir, '--observations', o], /regular file/);
    const alias = join(dir, 'alias.json');
    await symlink(p, alias);
    await cliReject(['--policy', alias, '--observations', o]);
    const hard = join(dir, 'hard.json');
    await link(p, hard);
    await cliReject(['--policy', p, '--observations', hard], /separate files/);
  });
});
