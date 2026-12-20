import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildBundle, SOURCE_FILES } from '../scripts/pilot-bundle.mjs';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const recipe = 'scripts/pilot-bundle.mjs';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('private bundle: exact Git bytes, deterministic output, exclusion and runnable extraction', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'silkbroad-bundle-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  await mkdir(root);
  const env = { PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
    HOME: temp, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  function git(...args) {
    return execFileSync('git', ['-C', root, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  }
  function commit(message) {
    git('add', '.');
    git('-c', 'user.name=Bundle fixture', '-c', 'user.email=bundle@localhost', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }
  for (const path of [...SOURCE_FILES, recipe]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await cp(join(source, path), join(root, path));
  }
  git('init', '-q');
  const excluded = ['owner.key', '.env', 'history.json', 'local.log', 'weights.gguf',
    'vendor/engine', 'network/peers.json', 'src/not-allowlisted.mjs'];
  for (const path of excluded) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), 'EXCLUDED_PRIVATE_SENTINEL');
  }
  const revision = commit('exact fixture source');
  await writeFile(join(root, 'untracked-prompt.txt'), 'UNTRACKED_PRIVATE_SENTINEL');

  let originalArchive, firstPath;
  await t.test('two isolated outputs match and extracted default dry run passes', async () => {
    const first = join(temp, 'first'), second = join(temp, 'second');
    await mkdir(first); await mkdir(second);
    firstPath = join(first, 'pilot.tar');
    const result1 = await buildBundle(root, revision, firstPath);
    // Neither dirty tracked source nor untracked private data is read.
    await writeFile(join(root, 'src/protocol.mjs'), 'DIRTY_WORKTREE_SENTINEL');
    const secondPath = join(second, 'pilot.tar');
    const result2 = await buildBundle(root, revision, secondPath);
    originalArchive = await readFile(firstPath);
    assert.deepEqual(await readFile(secondPath), originalArchive);
    assert.equal(result1.sha256, result2.sha256);
    assert.equal(result1.revision, revision);
    assert.equal(result1.sourceFiles, SOURCE_FILES.length);
    assert.ok(SOURCE_FILES.includes('src/quote-acceptance.mjs'), 'current mock startup needs quote acceptance');
    const tarText = originalArchive.toString('utf8');
    for (const secret of ['EXCLUDED_PRIVATE_SENTINEL', 'UNTRACKED_PRIVATE_SENTINEL', 'DIRTY_WORKTREE_SENTINEL']) {
      assert.equal(tarText.includes(secret), false);
    }
    const extracted = join(temp, 'extract'); await mkdir(extracted);
    execFileSync('tar', ['-xf', firstPath, '-C', extracted], { env });
    const paths = execFileSync('tar', ['-tf', firstPath], { env }).toString().trim().split('\n');
    assert.deepEqual(paths, [...SOURCE_FILES, 'BUNDLE-MANIFEST.json', 'SHA256SUMS'].sort());
    assert.equal(paths.includes('.git'), false);
    assert.equal(paths.includes(recipe), false);
    const manifest = JSON.parse(await readFile(join(extracted, 'BUNDLE-MANIFEST.json'), 'utf8'));
    assert.equal(manifest.revision, revision);
    assert.ok(manifest.files.some(entry => entry.path === 'src/quote-acceptance.mjs'));
    const instructions = await readFile(join(extracted, 'docs/PILOT-BUNDLE.md'), 'utf8');
    assert.ok(instructions.includes('## Standalone two-machine mock runbook'));
    const recipient = instructions.slice(instructions.indexOf('## Recipient'), instructions.indexOf('## Focused validation'));
    for (const match of recipient.matchAll(/node (src\/[a-z-]+\.mjs|scripts\/[a-z-]+\.mjs)/g)) {
      assert.ok(paths.includes(match[1]), 'recipient command must be in the bundle');
    }
    for (const entry of manifest.files) {
      assert.equal(digest(await readFile(join(extracted, entry.path))), entry.sha256);
    }
    execFileSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: extracted, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = execFileSync(process.execPath, ['scripts/demo.mjs'], {
      cwd: extracted, env: { PATH: env.PATH }, timeout: 30_000, maxBuffer: 64 * 1024,
    }).toString();
    assert.ok(out.includes('3 simulated credits; no funds moved'), 'extracted mock dry run must verify its receipt');
  });

  await t.test('missing provenance, symbolic revisions and overwrites fail clearly', async () => {
    const empty = join(temp, 'source-only'); await mkdir(empty);
    await assert.rejects(buildBundle(empty, revision, join(temp, 'missing.tar')), /git_provenance_unavailable/);
    await assert.rejects(buildBundle(root, 'HEAD', join(temp, 'head.tar')), /full_commit_revision_required/);
    await assert.rejects(buildBundle(root, revision.slice(0, 8), join(temp, 'short.tar')), /full_commit_revision_required/);
    await assert.rejects(buildBundle(root, 'f'.repeat(40), join(temp, 'unknown.tar')), /git_provenance_or_object_unavailable/);
    await assert.rejects(buildBundle(root, revision, firstPath), /output_already_exists/);
    assert.deepEqual(await readFile(firstPath), originalArchive);
  });
  const restore = () => git('restore', '--source=' + revision, '--staged', '--worktree', '.');

  await t.test('commit, tree and blob replacements never change the named revision bytes', async () => {
    restore();
    const path = join(root, 'src/protocol.mjs');
    await writeFile(path, (await readFile(join(source, 'src/protocol.mjs'))) +
      '\n// REPLACEMENT_SUBSTITUTION_SENTINEL\n');
    const replacement = commit('replacement target');
    const originalTree = git('rev-parse', revision + '^{tree}');
    const replacementTree = git('rev-parse', replacement + '^{tree}');
    const originalBlob = git('rev-parse', revision + ':src/protocol.mjs');
    const replacementBlob = git('rev-parse', replacement + ':src/protocol.mjs');
    for (const [kind, original, substitute] of [
      ['commit', revision, replacement],
      ['tree', originalTree, replacementTree],
      ['blob', originalBlob, replacementBlob],
    ]) {
      git('replace', original, substitute);
      try {
        // Positive control: ordinary Git really observes the local substitution.
        assert.ok(git('show', revision + ':src/protocol.mjs').includes('REPLACEMENT_SUBSTITUTION_SENTINEL'));
        const out = join(temp, 'replacement-' + kind + '.tar');
        await buildBundle(root, revision, out);
        assert.deepEqual(await readFile(out), originalArchive, kind + ' replacement must be ignored');
      } finally { git('replace', '-d', original); }
    }
  });

  await t.test('missing allowlisted source is not silently omitted', async () => {
    restore(); await rm(join(root, 'src/protocol.mjs'));
    const bad = commit('missing source');
    await assert.rejects(buildBundle(root, bad, join(temp, 'missing-source.tar')), /allowlisted_file_missing/);
  });

  await t.test('tracked symlinks are never followed or archived', async () => {
    restore(); await rm(join(root, 'src/protocol.mjs'));
    await symlink('../owner.key', join(root, 'src/protocol.mjs'));
    const bad = commit('unsafe symlink');
    await assert.rejects(buildBundle(root, bad, join(temp, 'symlink.tar')), /non_regular_source_rejected/);
  });

  await t.test('private-key PEM material in an allowed source path is refused', async () => {
    restore();
    await writeFile(join(root, 'src/protocol.mjs'), '// -----BEGIN PRIVATE KEY-----\nPRIVATE_SENTINEL\n');
    const bad = commit('unsafe embedded material');
    await assert.rejects(buildBundle(root, bad, join(temp, 'key.tar')), /private_key_material_rejected/);
  });

  await t.test('a different committed recipe cannot claim this format', async () => {
    restore();
    await writeFile(join(root, recipe), (await readFile(join(source, recipe))) + '\n// different recipe\n');
    const bad = commit('different recipe');
    await assert.rejects(buildBundle(root, bad, join(temp, 'recipe.tar')), /recipe_does_not_match_revision/);
  });

  await t.test('a new dependency outside the fixed allowlist fails the build', async () => {
    restore();
    await writeFile(join(root, 'src/cli.mjs'), (await readFile(join(source, 'src/cli.mjs'))) +
      "\nimport './not-allowlisted.mjs';\n");
    const bad = commit('unsupported dependency');
    await assert.rejects(buildBundle(root, bad, join(temp, 'dependency.tar')), /dependency_not_in_allowlist/);
  });
});
