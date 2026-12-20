import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(join(root, f), 'utf8');

test('contribution, security and conduct policies exist', () => {
  assert.match(read('CONTRIBUTING.md'), /npm test/);
  assert.match(read('SECURITY.md'), /Report a vulnerability/);
  assert.match(read('CODE_OF_CONDUCT.md'), /Contributor Covenant/);
});

test('CONTRIBUTING lists every integration package CI runs', () => {
  const ci = read('.github/workflows/test.yml');
  const doc = read('CONTRIBUTING.md');
  for (const [, dir] of ci.matchAll(/working-directory: (integration\/[\w-]+)/g)) {
    assert.ok(doc.includes(`\`${dir}\``), `${dir} missing from CONTRIBUTING.md`);
  }
});

test('policies carry no personal email addresses', () => {
  for (const f of ['CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md']) {
    assert.doesNotMatch(read(f), /[\w.+-]+@[\w-]+\.[\w.]+/, f);
  }
});
