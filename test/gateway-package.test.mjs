// SPDX-License-Identifier: Apache-2.0
// #246: with @silkbroad/openai-gateway installed, `silkbroad gateway` runs that package over a child `silkbroad mcp`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicID } from '../src/protocol.mjs';
import { cli, cliIn } from '../support/local-demo.mjs';

// Shaped like the package's bin: records its arguments, prints the listening line, exits with FAKE_EXIT.
const BIN = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./argv.json', import.meta.url), JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ origin: 'http://127.0.0.1:1', baseURL: 'http://127.0.0.1:1/v1', status: 'listening' }) + '\\n');
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);
`;

test('gateway runs the installed @silkbroad/openai-gateway package with a child mcp', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-gateway-pkg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules', '@silkbroad', 'openai-gateway');
  await mkdir(pkg, { recursive: true });
  await Promise.all([
    writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@silkbroad/openai-gateway', type: 'module',
      bin: { 'silkbroad-openai-gateway': './index.mjs' } })),
    writeFile(join(pkg, 'index.mjs'), BIN),
  ]);
  const key = join(dir, 'buyer.key');
  await cli('keygen', '--out', key);
  const seller = publicID(generateKeyPairSync('ed25519').privateKey) + '@http://127.0.0.1:9';
  const args = ['gateway', '--node', 'http://127.0.0.1:8', '--key', key, '--peer=' + seller, '--cap', '5', '--bind', '127.0.0.1:8402'];
  const out = await cliIn(['sh', '-c', 'cd "$0" && exec "$@"', dir], ...args);
  assert.deepEqual(JSON.parse(out), { origin: 'http://127.0.0.1:1', baseURL: 'http://127.0.0.1:1/v1', status: 'listening' });
  const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  assert.deepEqual(JSON.parse(await readFile(join(pkg, 'argv.json'), 'utf8')), ['--bind', '127.0.0.1:8402', '--',
    process.execPath, entry, 'mcp', '--node', 'http://127.0.0.1:8', '--key', key, '--peer=' + seller, '--cap', '5']);

  // The package's exit status is the gateway's, and bad gateway options still fail before it runs.
  await assert.rejects(cliIn(['sh', '-c', 'cd "$0" && FAKE_EXIT=3 exec "$@"', dir], ...args));
  await assert.rejects(cliIn(['sh', '-c', 'cd "$0" && exec "$@"', dir], 'gateway', '--node', 'http://127.0.0.1:8', '--key', key, '--cap', '5'),
    /provide an expected seller/);
  // Without the package there is no built-in gateway: it says where to get it.
  const empty = await mkdtemp(join(tmpdir(), 'silkbroad-gateway-none-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  await assert.rejects(cliIn(['sh', '-c', 'cd "$0" && exec "$@"', empty], ...args), /gateway needs @silkbroad\/openai-gateway \(SilkBroad\/connectors\)/);
});
