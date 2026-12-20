import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { stopNodes } from './local-demo.mjs';

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

// `silkbroad mcp` argv for a withNodes() buyer (for SDK transports that spawn it themselves).
export const mcpCommand = (n, cap, extra = []) => ({ command: process.execPath,
  args: [entry, 'mcp', '--node', n.buyerOrigin, '--key', n.buyerKey, '--peer=' + n.sellerPeer, '--cap', String(cap), ...extra] });

// Spawns `silkbroad mcp` and passes f a minimal newline-delimited JSON-RPC client.
export async function withMcp(n, cap, f, extra = []) {
  const { command, args } = mcpCommand(n, cap, extra);
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  const raw = [];
  createInterface({ input: child.stdout }).on('line', line => {
    raw.push(line);
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let next = 1;
  const rpc = (method, params) => new Promise(resolve => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  try { return await f({ rpc, notify, raw }); } finally { child.stdin.end(); await stopNodes([child]); }
}
