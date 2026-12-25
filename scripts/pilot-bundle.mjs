#!/usr/bin/env node
// Local-only, exact-revision packaging. No worktree data or Git history is exported.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
export const SOURCE_FILES = Object.freeze([
  'docs/PILOT-BUNDLE.md', 'docs/LOCAL-TLS.md', 'package.json',
  'scripts/demo.mjs', 'support/local-demo.mjs',
  'src/agent.mjs', 'src/buyer.mjs', 'src/cli.mjs', 'src/connector-process.mjs', 'src/connectors.mjs', 'src/digest-service.mjs', 'src/earnings.mjs', 'src/entry-nodes.mjs', 'src/grants.mjs',
  'src/inference.mjs', 'src/limits.mjs', 'src/market.mjs', 'src/metering.mjs', 'src/mcp.mjs', 'src/claims.mjs', 'src/moderation.mjs', 'src/node.mjs',
  'src/upstream-pricing.mjs', 'src/passes.mjs', 'src/protocol.mjs', 'src/quote-acceptance.mjs', 'src/quotes.mjs', 'src/referrals.mjs', 'src/services.mjs',
  'src/peer-source.mjs', 'src/review-service.mjs', 'src/simulation.mjs', 'src/spend-limits.mjs', 'src/transport.mjs', 'src/verification.mjs', 'src/x402-catalog.mjs',
].sort());
const RECIPE = 'scripts/pilot-bundle.mjs';
// Optional modules loaded only behind a flag; the bundle leaves them out and the CLI explains how to add them.
const OPTIONAL_IMPORTS = Object.freeze({ 'src/cli.mjs': ['../integration/peer-transport/cli.mjs', '../integration/testnet-payment/cli.mjs', '../integration/testnet-payment/x402-upstream.mjs'] });
// The one module that imports a file the seller names at run time (`serve --connector FILE`, #101).
const RUNTIME_IMPORTS = Object.freeze(['src/connectors.mjs']);
const sha256 = data => createHash('sha256').update(data).digest('hex');
function fail(code) { throw new Error(code); }
function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      env: { PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' },
      timeout: 10_000, maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch { fail('git_provenance_or_object_unavailable'); }
}
function octal(header, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length !== length - 1) fail('archive_field_overflow');
  header.write(text + '\0', offset, length, 'ascii');
}
function tarEntry(name, bytes, mode) {
  if (!/^[A-Za-z0-9_.\/-]+$/.test(name) || name.length > 100 ||
      name.startsWith('/') || name.split('/').includes('..')) fail('unsafe_archive_path');
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'ascii');
  octal(h, 100, 8, mode); octal(h, 108, 8, 0); octal(h, 116, 8, 0);
  octal(h, 124, 12, bytes.length); octal(h, 136, 12, 0);
  h.fill(32, 148, 156); h[156] = 48;
  h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
  octal(h, 329, 8, 0); octal(h, 337, 8, 0);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return Buffer.concat([h, bytes, Buffer.alloc((512 - bytes.length % 512) % 512)]);
}
function blob(root, entry) {
  const bytes = git(root, ['cat-file', 'blob', entry.oid]);
  if (bytes.length > 256 * 1024) fail('source_blob_too_large');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(bytes.toString('utf8'))) fail('private_key_material_rejected');
  return bytes;
}

export async function buildBundle(root, revision, destination) {
  if (!/^[0-9a-f]{40}$/.test(revision)) fail('full_commit_revision_required');
  if (!isAbsolute(destination)) fail('absolute_new_output_required');
  let canonicalRoot;
  try { canonicalRoot = await realpath(root); } catch { fail('git_provenance_unavailable'); }
  let top;
  try { top = git(canonicalRoot, ['rev-parse', '--show-toplevel']).toString('utf8').trim(); }
  catch { fail('git_provenance_unavailable'); }
  if (await realpath(top) !== canonicalRoot) fail('not_repository_root');
  if (git(canonicalRoot, ['cat-file', '-t', revision]).toString().trim() !== 'commit') fail('revision_is_not_commit');
  const tree = git(canonicalRoot, ['rev-parse', '--verify', revision + '^{tree}']).toString().trim();
  if (!/^[0-9a-f]{40}$/.test(tree)) fail('invalid_git_tree');
  const names = [...SOURCE_FILES, RECIPE];
  const entries = new Map();
  for (const record of git(canonicalRoot, ['ls-tree', '-z', revision, '--', ...names]).toString('utf8').split('\0')) {
    if (!record) continue;
    const match = record.match(/^([0-9]{6}) ([a-z]+) ([0-9a-f]{40})\t(.+)$/);
    if (!match || !names.includes(match[4])) fail('unexpected_tree_entry');
    const [, mode, type, oid, path] = match;
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) fail('non_regular_source_rejected');
    entries.set(path, { path, mode, oid });
  }
  if (entries.size !== names.length || names.some(name => !entries.has(name))) fail('allowlisted_file_missing');
  const recipeBytes = blob(canonicalRoot, entries.get(RECIPE));
  if (sha256(recipeBytes) !== sha256(await readFile(self))) fail('recipe_does_not_match_revision');
  const payload = new Map();
  const records = [];
  for (const path of SOURCE_FILES) {
    const entry = entries.get(path), bytes = blob(canonicalRoot, entry);
    payload.set(path, { bytes, mode: entry.mode === '100755' ? 0o755 : 0o644 });
    records.push({ path, bytes: bytes.length, gitBlob: entry.oid, gitMode: entry.mode, sha256: sha256(bytes) });
  }
  for (const [path, file] of payload) {
    if (!path.endsWith('.mjs')) continue;
    const text = file.bytes.toString('utf8');
    const patterns = [/\bfrom\s+['"]([^'"]+)['"]/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]/g, /\bimport\s+['"]([^'"]+)['"]/g];
    if (!RUNTIME_IMPORTS.includes(path) && /\bimport\s*\(\s*[^'"\s]/.test(text)) fail('dynamic_dependency_not_supported');
    for (const pattern of patterns) for (const match of text.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier.startsWith('node:')) continue;
      if (pattern === patterns[1] && OPTIONAL_IMPORTS[path]?.includes(specifier)) continue;
      if (!specifier.startsWith('.') ||
          !payload.has(posix.normalize(posix.join(posix.dirname(path), specifier)))) {
        fail('dependency_not_in_allowlist');
      }
    }
  }
  let pkg;
  try { pkg = JSON.parse(payload.get('package.json').bytes.toString('utf8')); } catch { fail('invalid_runtime_metadata'); }
  if (pkg.private !== true || pkg.type !== 'module' || typeof pkg.engines?.node !== 'string' ||
      pkg.dependencies || pkg.devDependencies) fail('unsupported_runtime_metadata');
  const manifest = Buffer.from(JSON.stringify({
    schema: 'silkbroad-private-mock-bundle/v1', revision, sourceTree: tree,
    recipe: { path: RECIPE, gitBlob: entries.get(RECIPE).oid, sha256: sha256(recipeBytes) },
    scope: 'private-two-machine-mock-pilot-source-only',
    runtime: { node: pkg.engines.node, type: pkg.type, packageVersion: pkg.version,
      dependencies: 'node-builtins-only', defaultDryRun: 'node scripts/demo.mjs' },
    archive: { format: 'ustar', compression: 'none', mtime: 0, uid: 0, gid: 0 },
    files: records,
  }, null, 2) + '\n');
  payload.set('BUNDLE-MANIFEST.json', { bytes: manifest, mode: 0o644 });
  const sums = [...payload].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, file]) => sha256(file.bytes) + '  ' + path).join('\n') + '\n';
  payload.set('SHA256SUMS', { bytes: Buffer.from(sums), mode: 0o644 });
  const archive = Buffer.concat([...payload.keys()].sort().map(path => {
    const file = payload.get(path); return tarEntry(path, file.bytes, file.mode);
  }).concat([Buffer.alloc(1024)]));
  let handle, created = false;
  try {
    handle = await open(destination, 'wx', 0o600); created = true;
    await handle.writeFile(archive); await handle.sync();
  } catch (error) {
    if (created) await rm(destination, { force: true });
    fail(error.code === 'EEXIST' ? 'output_already_exists' : 'output_write_failed');
  } finally { await handle?.close(); }
  return { result: 'created', revision, sourceFiles: SOURCE_FILES.length,
    archiveEntries: payload.size, bytes: archive.length, sha256: sha256(archive) };
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/pilot-bundle.mjs --revision FULL_COMMIT_SHA --out /absolute/new.tar\n' +
      'Reads local Git objects only. No source-only fallback, fetch, upload, tag or worktree data.'); return;
  }
  if (args.length !== 4 || args[0] !== '--revision' || args[2] !== '--out') fail('usage');
  const result = await buildBundle(resolve(dirname(self), '..'), args[1], args[3]);
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    const codes = new Set(['usage', 'git_provenance_unavailable', 'git_provenance_or_object_unavailable',
      'full_commit_revision_required', 'absolute_new_output_required', 'not_repository_root',
      'revision_is_not_commit', 'invalid_git_tree', 'unexpected_tree_entry', 'non_regular_source_rejected',
      'allowlisted_file_missing', 'recipe_does_not_match_revision', 'source_blob_too_large',
      'private_key_material_rejected', 'dynamic_dependency_not_supported', 'dependency_not_in_allowlist',
      'invalid_runtime_metadata', 'unsupported_runtime_metadata', 'unsafe_archive_path',
      'archive_field_overflow', 'output_already_exists', 'output_write_failed']);
    const code = codes.has(error.message) ? error.message : 'bundle_failed';
    console.error('pilot-bundle: ' + code); process.exitCode = code === 'usage' ? 64 : 1;
  });
}
