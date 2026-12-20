import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('README stays short', () => {
  assert.ok(readFileSync(join(root, 'README.md'), 'utf8').split('\n').length <= 120);
});

test('relative Markdown links resolve', () => {
  const files = execFileSync('git', ['-C', root, 'ls-files', '*.md']).toString().trim().split('\n')
    .filter(f => f && existsSync(join(root, f)));
  const broken = [];
  for (const f of files) {
    for (const [, target] of readFileSync(join(root, f), 'utf8').matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      if (!existsSync(join(root, dirname(f), target))) broken.push(`${f} -> ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});
