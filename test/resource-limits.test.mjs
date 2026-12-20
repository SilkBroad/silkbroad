// docs/RESOURCE-LIMITS.md must match the source: every `NAME` row's value is the constant's source expression.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const doc = readFileSync(join(root, 'docs/RESOURCE-LIMITS.md'), 'utf8');
const rows = [...doc.matchAll(/^\| `([A-Z_]+)`[^|]*\| `([^`]+)` \| (\S+) \|$/gm)];

test('resource limits doc lists the limits with their current values', () => {
  assert.ok(rows.length >= 25, `only ${rows.length} rows parsed`);
  const wrong = [];
  for (const [, name, value, file] of rows) {
    const source = readFileSync(join(root, file), 'utf8');
    const found = source.match(new RegExp(`(?:^|\\n)\\s*(?:export )?const ${name} = ([^;]+);`));
    if (found?.[1].trim() !== value) wrong.push(`${name} in ${file}: doc ${value}, source ${found?.[1] ?? 'missing'}`);
  }
  assert.deepEqual(wrong, []);
});
