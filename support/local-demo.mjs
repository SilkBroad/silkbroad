import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const invoke = promisify(execFile);
export async function cli(...args) {
  return cliIn([], ...args);
}

// Runs the CLI behind a command prefix, e.g. ['ip', 'netns', 'exec', NAME] to run inside a network namespace.
export async function cliIn(prefix, ...args) {
  const [file, ...rest] = [...prefix, process.execPath, entry, ...args];
  const { stdout } = await invoke(file, rest, { timeout: 8000 });
  return stdout.trimEnd();
}

export async function cliInput(input, ...args) {
  const result = invoke(process.execPath, [entry, ...args], { timeout: 8000 });
  result.child.stdin.on('error', () => {});
  result.child.stdin.end(input);
  const { stdout } = await result;
  return stdout.trimEnd();
}

export async function ports(count) {
  const sockets = Array.from({ length: count }, () => createServer());
  try {
    await Promise.all(sockets.map(s => { s.listen(0, '127.0.0.1'); return once(s, 'listening'); }));
    return sockets.map(s => '127.0.0.1:' + s.address().port);
  } finally {
    await Promise.all(sockets.map(s => new Promise(resolve => s.close(resolve))));
  }
}

export async function start(children, ...args) {
  return startIn(children, [], ...args);
}

export async function startIn(children, prefix, ...args) {
  const [file, ...rest] = [...prefix, process.execPath, entry, 'serve', ...args];
  const process_ = spawn(file, rest, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(process_);
  let output = '';
  let errors = '';
  process_.stderr.on('data', bytes => { errors += String(bytes); });
  process_.output = () => output;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('node did not start: ' + errors)), 4000);
    const fail = error => { clearTimeout(timer); reject(error); };
    process_.once('error', fail);
    process_.once('exit', status => fail(new Error('node exited ' + status + ': ' + errors)));
    process_.stdout.on('data', bytes => {
      output += String(bytes);
      if (!output.includes('\n')) return;
      try {
        const status = JSON.parse(output.split('\n', 1)[0]);
        if (status.status !== 'listening') throw new Error('unexpected node startup status');
        clearTimeout(timer);
        resolve(status);
      } catch (error) { fail(error); }
    });
  });
}

export async function eventually(f, label, attempts = 30) {
  for (let i = 0; i < attempts; i++) {
    const value = await f();
    if (value) return value;
    await sleep(25);
  }
  throw new Error('condition not observed: ' + label);
}

export async function withNodes(f, { sellerArgs = [], buyerArgs = [], competitorPrice, sellerOffer = '3' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-'));
  const children = [];
  try {
    await chmod(dir, 0o700);
    const competing = competitorPrice !== undefined;
    const [sellerAddr, buyerAddr, competitorAddr] = await ports(competing ? 3 : 2);
    const sellerOrigin = 'http://' + sellerAddr;
    const buyerOrigin = 'http://' + buyerAddr;
    const sellerKey = join(dir, 'seller.key');
    const buyerKey = join(dir, 'buyer.key');
    const [sellerID, buyerID] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey)]);
    const sellerPeer = sellerID + '@' + sellerOrigin;
    const buyerPeer = buyerID + '@' + buyerOrigin;
    const competitorKey = join(dir, 'competitor.key');
    const competitorID = competing ? await cli('keygen', '--out', competitorKey) : null;
    const competitorOrigin = competing ? 'http://' + competitorAddr : null;
    const competitorPeer = competing ? competitorID + '@' + competitorOrigin : null;
    await Promise.all([
      start(children, '--bind', sellerAddr, '--key', sellerKey,
        ...(sellerOffer === null ? [] : ['--offer', sellerOffer]), '--peer=' + buyerPeer, ...sellerArgs),
      start(children, '--bind', buyerAddr, '--key', buyerKey, '--bid', 'A custom summarizer with JSON output',
        '--bid-max', '5', '--peer=' + sellerPeer, ...(competing ? ['--peer=' + competitorPeer] : []), ...buyerArgs),
      ...(competing ? [start(children, '--bind', competitorAddr, '--key', competitorKey,
        '--offer', String(competitorPrice), '--peer=' + buyerPeer)] : []),
    ]);
    const sellerOutput = children[0].output;
    return await f({ sellerOutput, sellerOrigin, buyerOrigin, sellerID, buyerID, sellerKey, buyerKey, sellerPeer, buyerPeer, competitorID, competitorOrigin, competitorPeer });
  } finally {
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
  }
}

export async function stopNodes(children) {
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 1500);
    try { await closed; } finally { clearTimeout(deadline); }
  }));
}
