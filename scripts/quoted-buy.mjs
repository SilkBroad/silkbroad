import { X509Certificate } from 'node:crypto';
import { openSync, closeSync, fstatSync, readSync, constants } from 'node:fs';
import { verifyJobResponse } from '../src/buyer.mjs';
import { MAX_QUOTED_JOB } from '../src/node.mjs';
import {
  checkListing, decode, encode, insist, integer, MAX_CREDITS, MAX_MESSAGE, parsePeer, publicKey,
} from '../src/protocol.mjs';
import { checkQuoteAcceptance } from '../src/quote-acceptance.mjs';
import { exchange, JOBS } from '../src/transport.mjs';

const fields = ['buyer', 'peer', 'certificate', 'demand', 'offer', 'quote', 'job', 'acceptance', 'cap'];
const usage = `Quoted local buy (explicit pins; simulated credits only)
  node scripts/quoted-buy.mjs --buyer BUYER_ID --peer=SELLER_ID@https://127.0.0.1:PORT
    --certificate SELLER_CERT --demand FILE --offer FILE --quote FILE --job FILE
    --acceptance FILE --cap INTEGER
Supply the original complete signed records. No key generation, signing, discovery,
preflight, retry, fallback, pin installation, wallet or payment operation is performed.
Output contains ordinary verified chunk and receipt envelopes after complete verification.
`;

function options(args) {
  const values = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-z][a-z-]*)(?:=(.*))?$/s.exec(args[i]);
    insist(match && fields.includes(match[1]) && !Object.hasOwn(values, match[1]), 'invalid option');
    const value = match[2] ?? args[++i];
    insist(typeof value === 'string' && value.length > 0, 'missing option value');
    values[match[1]] = value;
  }
  insist(fields.every(name => Object.hasOwn(values, name)), 'missing required option');
  return values;
}
function readBounded(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    insist(stat.isFile() && stat.size <= limit, 'expected bounded regular file');
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    insist(size <= limit, 'input too large');
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}
function envelope(path) {
  const bytes = readBounded(path, MAX_MESSAGE + 1);
  return decode(bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes);
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') { process.stdout.write(usage); return; }
  const o = options(args), peer = parsePeer(o.peer);
  publicKey(o.buyer);
  insist(peer.origin.startsWith('https://'), 'quoted buy requires pinned HTTPS');
  insist(/^(0|[1-9][0-9]*)$/.test(o.cap), 'invalid local cap');
  const cap = integer(Number(o.cap), 0, MAX_CREDITS, 'local cap');
  const certificate = readBounded(o.certificate, 16 * 1024);
  new X509Certificate(certificate); // Reject malformed local pin bytes before connecting.
  const payload = Object.fromEntries(['demand', 'offer', 'quote', 'job', 'acceptance']
    .map(name => [name, envelope(o[name])]));
  const { demand, offer, quote, job, acceptance } = payload;
  const listing = checkListing(offer, { peer });
  insist(listing.side === 'offer' && listing.details.quoteRequired === true &&
    listing.details.quoteAcceptanceRequired === true, 'expected acceptance-required seller offer');
  const accepted = checkQuoteAcceptance(acceptance, { demand, offer, quote, job, buyer: o.buyer, seller: peer.id });
  integer(job.body.maxCredits, 0, cap, 'signed job cap within local cap');
  insist(encode(payload).length <= MAX_QUOTED_JOB, 'oversized quoted request');
  const timeout = Math.min(25_000, accepted.expiresAt * 1000 - Date.now());
  insist(timeout > 0, 'expired quoted request');
  // Exactly one dispatch. Neither rejection nor an uncertain response enters selection again.
  const response = await exchange(peer.origin, JOBS, { method: 'POST', payload, certificate, timeout });
  const chunks = [];
  const { receipt } = await verifyJobResponse(response, peer, offer, job, chunk => chunks.push(chunk));
  // Keep bounded chunks private until the terminal receipt and end of stream both verify.
  process.stdout.write([...chunks, receipt].map(frame => encode(frame).toString()).join('\n') + '\n');
}

try { await main(); }
catch {
  process.stderr.write('quoted-buy: verification or dispatch failed; do not retry an unresolved job\n');
  process.exitCode = 1;
}
