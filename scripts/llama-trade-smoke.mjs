import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { cli, eventually, ports, withNodes } from '../support/local-demo.mjs';
import { LLAMA_SERVICE } from '../src/inference.mjs';
import { insist, verify } from '../src/protocol.mjs';

const binary = process.env.LLAMA_BIN, weights = process.env.LLAMA_MODEL;
insist(binary && weights, 'set LLAMA_BIN and LLAMA_MODEL to the verified local binary and weights');
const [bind] = await ports(1);
const port = bind.split(':')[1];
const alias = 'silk-stories';
const daemon = spawn(resolve(binary), [
  '-m', resolve(weights), '--alias', alias, '--host', '127.0.0.1', '--port', port, '-c', '512',
  '-t', '2', '-ngl', '0', '--no-webui',
], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH } });
const exited = once(daemon, 'close');
void exited.catch(() => {}); // caught in the foreground on startup failure
let errors = '';
daemon.stderr.on('data', bytes => { errors = (errors + String(bytes)).slice(-4000); });
try {
  await eventually(async () => {
    if (daemon.exitCode !== null || !daemon.pid) throw new Error('llama.cpp startup failed: ' + errors);
    return fetch('http://' + bind + '/health', { signal: AbortSignal.timeout(250) })
      .then(r => { void r.body?.cancel(); return r.ok; }, () => false);
  }, 'live pinned local model', 260);

  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length,
      'live model listing', 150);
    const lines = (await cli('buy', '--node', n.buyerOrigin, '--key', n.buyerKey, '--peer=' + n.sellerPeer,
      '--cap', '4', '--service', LLAMA_SERVICE, '--model', alias, '--prompt', 'Once upon a time')).split('\n').map(JSON.parse);
    const receipt = verify(lines.pop(), 'receipt', n.sellerID);
    const output = lines.map(e => verify(e, 'chunk', n.sellerID).text).join('');
    insist(receipt.simulatedCharged === 3 && output.startsWith(', there was a little'),
      'unexpected real-model result or simulated charge');
    console.log('PASS: independent peers streamed real CPU model output and verified a 3-credit simulated receipt');
  }, { sellerArgs: ['--llama-model', alias, '--llama-port', port] });
} finally {
  if (daemon.pid && daemon.exitCode === null) {
    daemon.kill('SIGTERM');
    const limit = setTimeout(() => daemon.kill('SIGKILL'), 1000);
    try { await exited; } finally { clearTimeout(limit); }
  }
}
