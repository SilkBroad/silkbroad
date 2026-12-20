import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ports } from '../support/local-demo.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);

test('docs/QUICKSTART-AGENTS.md runs end to end: MCP buys from a local seller', async () => {
  const doc = await readFile(new URL('../docs/QUICKSTART-AGENTS.md', import.meta.url), 'utf8');
  const blocks = [...doc.matchAll(/```sh\n([\s\S]*?)```/g)].map(m => m[1]);
  assert.ok(blocks.length >= 4, 'quickstart has its command blocks');
  // Swap the documented ports for free ones so the test cannot collide with other listeners.
  const free = (await ports(2)).map(a => a.split(':')[1]);
  const script = blocks.join('\n').replace(/\b710([12])\b/g, (_, i) => free[Number(i) - 1]);
  const { stdout } = await run('bash', ['-euo', 'pipefail', '-c',
    'trap \'kill $(jobs -p) 2>/dev/null || true\' EXIT\n' + script], { cwd: root, timeout: 30000 });
  const lines = stdout.trim().split('\n');
  assert.match(lines.find(l => l.startsWith('node ')), new RegExp('src/cli\\.mjs mcp --node http://127\\.0\\.0\\.1:' + free[1]));
  const mcp = lines.filter(l => l.includes('"jsonrpc"')).map(JSON.parse);
  assert.equal(mcp.find(m => m.id === 1).result.serverInfo.name, 'silkbroad');
  const bought = mcp.find(m => m.id === 2).result;
  assert.equal(bought.isError, false);
  assert.equal(bought.structuredContent.output, 'mock: Hello over MCP');
});
