// Explicit local file inputs and stdout only. No pin store, dial or install API.
import { createPrivateKey } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { checkPeerCard, createPeerCard, MAX_PEER_CARD_BYTES } from '../src/peer-card.mjs';
import { clock, encode, insist, integer } from '../src/protocol.mjs';

const usage = `Usage:
  node scripts/peer-card.mjs issue --key FILE --endpoint URL --certificate FILE --expires-at UNIX_SECONDS
  node scripts/peer-card.mjs verify --card FILE --known-key=PUBLIC_ID --endpoint URL --certificate FILE [--not-after UNIX_SECONDS]
Offline only. Inputs are bounded regular files; output is canonical JSON without LF.
Verification emits metadata, grants no dial authority, and never installs a pin.
`;
const MAX_LOCAL_BYTES = 16 * 1024;

function options(args, allowed) {
  const result = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const equals = args[i].indexOf('=');
    const name = equals < 0 ? args[i] : args[i].slice(0, equals);
    insist(allowed.includes(name), 'unknown option ' + name);
    insist(!Object.hasOwn(result, name), 'duplicate option ' + name);
    const value = equals < 0 ? args[++i] : args[i].slice(equals + 1);
    insist(typeof value === 'string' && value.length > 0 &&
      (equals >= 0 || !value.startsWith('--')), 'missing value for ' + name);
    result[name] = value;
  }
  return result;
}
function required(values, name) {
  insist(Object.hasOwn(values, name), 'missing ' + name);
  return values[name];
}
function timestamp(text) {
  insist(typeof text === 'string' && /^[1-9][0-9]*$/.test(text), 'expected positive integer Unix seconds');
  return integer(Number(text), 1, Number.MAX_SAFE_INTEGER, 'deadline');
}
function readBounded(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    insist(stat.isFile() && stat.size <= limit, 'expected regular file of at most ' + limit + ' bytes');
    const bytes = Buffer.alloc(limit + 1);
    let total = 0, count;
    while (total <= limit && (count = readSync(fd, bytes, total, bytes.length - total, null)) > 0) total += count;
    insist(total <= limit, 'input file grew beyond ' + limit + ' bytes');
    return bytes.subarray(0, total);
  } finally { closeSync(fd); }
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' && args.length === 0) { process.stdout.write(usage); return; }
  insist(command === 'issue' || command === 'verify', usage);
  const names = command === 'issue' ? ['--key', '--endpoint', '--certificate', '--expires-at'] :
    ['--card', '--known-key', '--endpoint', '--certificate', '--not-after'];
  const o = options(args, names);
  for (const name of names.filter(name => name !== '--not-after')) required(o, name);
  const certificate = readBounded(o['--certificate'], MAX_LOCAL_BYTES);
  if (command === 'issue') {
    const expiresAt = timestamp(o['--expires-at']);
    const key = createPrivateKey(readBounded(o['--key'], MAX_LOCAL_BYTES));
    const now = clock();
    const bytes = createPeerCard({ key, endpoint: o['--endpoint'], certificate, now, ttl: expiresAt - now });
    process.stdout.write(bytes);
  } else {
    const checked = checkPeerCard(readBounded(o['--card'], MAX_PEER_CARD_BYTES), {
      knownKey: o['--known-key'], expectedEndpoint: o['--endpoint'], certificate,
    });
    if (o['--not-after'] !== undefined) {
      insist(checked.expiresAt <= timestamp(o['--not-after']), 'peer card exceeds verification deadline');
    }
    process.stdout.write(encode({ status: 'verified', ...checked }));
  }
}
try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
