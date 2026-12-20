// Offline file consistency only: no RPC client, wallet, signing or transaction construction.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonical, decode, sha256 } from '../src/protocol.mjs';

export const POLICY_LIMIT = 16 * 1024;
export const OBSERVATION_LIMIT = 512 * 1024;
const roles = ['settlement', 'collector', 'token'];
const emptySha256 = sha256(Buffer.alloc(0));
const zeroAddress = '0x' + '0'.repeat(40);
class EvidenceError extends Error {}
function requireEvidence(condition, message) { if (!condition) throw new EvidenceError(message); }
function fields(value, names, label) {
  requireEvidence(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(n => Object.hasOwn(value, n)), label + ': missing or unknown fields');
}
function positiveHash(value, label, prefix = false, length = 64) {
  const body = prefix && typeof value === 'string' && value.startsWith('0x') ? value.slice(2) : value;
  requireEvidence(typeof value === 'string' && (!prefix || value.startsWith('0x')) &&
    typeof body === 'string' && new RegExp('^[0-9a-f]{' + length + '}$').test(body) &&
    !/^0+$/.test(body), label + ': expected nonzero lowercase hash');
  if (!prefix && length === 64) requireEvidence(body !== emptySha256, label + ': empty code/content hash');
}
function address(value, label, allowZero = false) {
  requireEvidence(typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) &&
    (allowZero || value !== zeroAddress), label + ': invalid address');
}
function chain(value) {
  requireEvidence(typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value) &&
    BigInt(value) < (1n << 256n), 'chainId: expected positive canonical decimal uint256 string');
}
function ref(value, label) {
  fields(value, ['number', 'hash'], label);
  requireEvidence(typeof value.number === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(value.number),
    label + ': invalid block number');
  positiveHash(value.hash, label + ' hash', true);
}
function same(actual, expected, label) {
  requireEvidence(canonical(actual) === canonical(expected), label + ': does not match expected pin');
}
function label(value, name, max = 80) {
  requireEvidence(typeof value === 'string' && value.length >= 1 && value.length <= max &&
    /^[\x20-\x7e]+$/.test(value) && value.trim() === value &&
    !/^(unknown|unverified|inconclusive|pending|tbd|n\/a|null|none|placeholder|example)$/i.test(value),
  name + ': explicit value required');
}
function runtime(value, name, observed = false) {
  fields(value, observed ? ['bytes', 'sha256', 'hex'] : ['bytes', 'sha256'], name);
  requireEvidence(Number.isSafeInteger(value.bytes) && value.bytes > 0 && value.bytes <= 65536,
    name + ': positive bounded byte length required');
  positiveHash(value.sha256, name + ' SHA-256');
  if (observed) {
    requireEvidence(typeof value.hex === 'string' && /^0x(?:[0-9a-f]{2})+$/.test(value.hex) &&
      value.hex.length === 2 + value.bytes * 2, name + ': nonempty hex must match declared byte length');
    requireEvidence(sha256(Buffer.from(value.hex.slice(2), 'hex')) === value.sha256,
      name + ': supplied code does not match SHA-256');
  }
}
function provenance(value, anchor, name) {
  fields(value, ['source', 'build', 'creation'], name);
  fields(value.source, ['repository', 'revision', 'path'], name + ' source');
  requireEvidence(typeof value.source.repository === 'string' &&
    /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/.test(value.source.repository), name + ': invalid repository identifier');
  positiveHash(value.source.revision, name + ' source revision', false, 40);
  requireEvidence(typeof value.source.path === 'string' && value.source.path.length <= 160 &&
    /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value.source.path) &&
    value.source.path.split('/').every(p => p !== '.' && p !== '..'), name + ': invalid source path');
  fields(value.build, ['compilerVersion', 'settingsSha256', 'artifactSha256', 'immutablesSha256'], name + ' build');
  requireEvidence(typeof value.build.compilerVersion === 'string' &&
    /^[0-9]+\.[0-9]+\.[0-9]+(?:\+[A-Za-z0-9.-]{1,64})?$/.test(value.build.compilerVersion) &&
    value.build.compilerVersion.length <= 80, name + ': exact compiler version required');
  for (const k of ['settingsSha256', 'artifactSha256', 'immutablesSha256']) positiveHash(value.build[k], name + ' ' + k);
  fields(value.creation, ['transactionHash', 'block', 'constructorSha256'], name + ' creation');
  positiveHash(value.creation.transactionHash, name + ' creation transaction', true);
  positiveHash(value.creation.constructorSha256, name + ' constructor descriptor');
  ref(value.creation.block, name + ' creation block');
  requireEvidence(BigInt(value.creation.block.number) <= BigInt(anchor.number), name + ': creation is after observation');
  if (value.creation.block.number === anchor.number) same(value.creation.block, anchor, name + ' creation block');
}
function deployment(value, owner, anchor, name, observed) {
  fields(value, ['kind', 'provenance', 'proxy'], name);
  provenance(value.provenance, anchor, name + ' provenance');
  if (value.kind === 'direct') {
    requireEvidence(value.proxy === null, name + ': direct deployment requires explicit null proxy');
  } else {
    requireEvidence(value.kind === 'proxy', name + ': unresolved deployment kind');
    fields(value.proxy, ['layout', 'layoutSha256', 'implementation', 'admin', 'beacon'], name + ' proxy');
    requireEvidence(['eip1967', 'custom'].includes(value.proxy.layout), name + ': explicit supported proxy layout required');
    positiveHash(value.proxy.layoutSha256, name + ' proxy layout descriptor');
    address(value.proxy.admin, name + ' proxy admin', true);
    requireEvidence(value.proxy.beacon === null, name + ': beacon/unresolved proxy chains are unsupported');
    fields(value.proxy.implementation, ['address', 'runtime', 'provenance'], name + ' implementation');
    address(value.proxy.implementation.address, name + ' implementation');
    requireEvidence(value.proxy.implementation.address !== owner, name + ': self-referential implementation');
    runtime(value.proxy.implementation.runtime, name + ' implementation runtime', observed);
    provenance(value.proxy.implementation.provenance, anchor, name + ' implementation provenance');
  }
}
function domain(value, chainId, owner, name) {
  fields(value, ['name', 'version', 'chainId', 'verifyingContract', 'separator'], name);
  label(value.name, name + ' name'); label(value.version, name + ' version');
  chain(value.chainId); address(value.verifyingContract, name + ' verifying contract');
  requireEvidence(value.chainId === chainId && value.verifyingContract === owner, name + ': wrong chain or verifying contract');
  positiveHash(value.separator, name + ' separator', true);
}
function contract(value, role, context, observed) {
  const names = ['address', 'runtime', 'deployment'];
  if (observed) names.push('at');
  if (role === 'collector') names.push('settlement');
  else names.push('domain');
  if (role === 'token') names.push('decimals');
  fields(value, names, role);
  address(value.address, role);
  runtime(value.runtime, role + ' runtime', observed);
  deployment(value.deployment, value.address, context.anchor, role + ' deployment', observed);
  if (observed) { ref(value.at, role + ' observation block'); same(value.at, context.anchor, role + ' observation block'); }
  if (role === 'collector') {
    address(value.settlement, 'collector settlement binding');
    requireEvidence(value.settlement === context.settlement, 'collector: wrong settlement binding');
  } else domain(value.domain, context.chainId, value.address, role + ' domain');
  if (role === 'token') requireEvidence(Number.isSafeInteger(value.decimals) && value.decimals >= 0 &&
    value.decimals <= 255, 'token: explicit integer decimals required');
}

export function checkNetworkEvidence(policy, observations) {
  fields(policy, ['schemaVersion', 'chainId', 'anchor', 'contracts'], 'policy');
  fields(observations, ['schemaVersion', 'chainId', 'block', 'canonicalBlock', 'contracts'], 'observations');
  requireEvidence(policy.schemaVersion === 1 && observations.schemaVersion === 1, 'unsupported schema version');
  chain(policy.chainId); chain(observations.chainId); same(observations.chainId, policy.chainId, 'chainId');
  ref(policy.anchor, 'policy anchor'); ref(observations.block, 'observation block');
  ref(observations.canonicalBlock, 'canonical lookup block');
  same(observations.block, policy.anchor, 'observation anchor');
  same(observations.canonicalBlock, policy.anchor, 'canonical lookup');
  fields(policy.contracts, roles, 'policy contracts'); fields(observations.contracts, roles, 'observed contracts');
  const addresses = [];
  for (const role of roles) {
    contract(policy.contracts[role], role, {
      chainId: policy.chainId, anchor: policy.anchor, settlement: policy.contracts.settlement.address,
    }, false);
    contract(observations.contracts[role], role, {
      chainId: observations.chainId, anchor: observations.block, settlement: observations.contracts.settlement.address,
    }, true);
    const { at, ...reported } = structuredClone(observations.contracts[role]);
    delete reported.runtime.hex;
    if (reported.deployment.kind === 'proxy') delete reported.deployment.proxy.implementation.runtime.hex;
    same(reported, policy.contracts[role], role);
    addresses.push(policy.contracts[role].address);
  }
  requireEvidence(new Set(addresses).size === roles.length, 'contract roles require distinct addresses');
  return {
    schemaVersion: 1, status: 'consistent', scope: 'offline-evidence-consistency-only',
    chainId: policy.chainId, anchor: { ...policy.anchor }, contractsCompared: roles.length,
    operationAuthorized: false, networkVerified: false,
  };
}

async function boundedFile(filename, limit) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireEvidence(stat.isFile() && stat.size > 0 && stat.size <= limit, 'input must be a nonempty bounded regular file');
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const result = await file.read(bytes, size, bytes.length - size);
      if (result.bytesRead === 0) break;
      size += result.bytesRead;
    }
    requireEvidence(size > 0 && size <= limit, 'input exceeds byte limit');
    const raw = bytes.subarray(0, size);
    return { value: decode(raw, limit), digest: sha256(raw), identity: stat.dev + ':' + stat.ino };
  } finally { await file.close(); }
}
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true,
    options: { policy: { type: 'string' }, observations: { type: 'string' } } });
  requireEvidence(positionals.length === 0 && values.policy && values.observations,
    'expected --policy FILE --observations FILE');
  requireEvidence(resolve(values.policy) !== resolve(values.observations), 'policy and observations must be separate files');
  const policy = await boundedFile(values.policy, POLICY_LIMIT);
  const observations = await boundedFile(values.observations, OBSERVATION_LIMIT);
  requireEvidence(policy.identity !== observations.identity, 'policy and observations must be separate files');
  const result = checkNetworkEvidence(policy.value, observations.value);
  console.log(canonical({ ...result, policySha256: policy.digest, observationsSha256: observations.digest }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof EvidenceError ? 'offline preflight rejected: ' + error.message :
      'offline preflight rejected: invalid arguments or bounded canonical JSON input');
    process.exitCode = 1;
  });
}
