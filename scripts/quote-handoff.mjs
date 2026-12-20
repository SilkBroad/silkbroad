import { createReadStream } from 'node:fs';
import {
  decode, encode, envelopeID, insist, integer, loadKey, MAX_CREDITS, MAX_MESSAGE,
  publicID, serviceID,
} from '../src/protocol.mjs';
import { createQuote, checkQuote } from '../src/quotes.mjs';
import { readBytes } from '../src/transport.mjs';

const usage = `Local signed quote handoff (no network or execution)
  node scripts/quote-handoff.mjs issue --key SELLER_KEY --buyer BUYER_ID
    --demand FILE|- --offer FILE|- [--expires-at UNIX_SECONDS]
  node scripts/quote-handoff.mjs check --key BUYER_KEY --seller SELLER_ID
    --demand FILE|- --offer FILE|- --quote FILE|-
    --service SERVICE --price INTEGER --expires-by UNIX_SECONDS
One envelope may come from stdin (-). Output is canonical JSON followed by LF.
check derives the buyer ID from its key; it emits no signed acceptance.
`;

function options(args, allowed, required) {
  const result = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-z][a-z-]*)(?:=(.*))?$/s.exec(args[i]);
    insist(match && allowed.includes(match[1]) && !Object.hasOwn(result, match[1]), 'invalid option');
    const value = match[2] ?? args[++i];
    insist(typeof value === 'string' && value.length > 0, 'missing option value');
    result[match[1]] = value;
  }
  insist(required.every(name => Object.hasOwn(result, name)), 'missing required option');
  return result;
}
function number(value, min, max) {
  insist(typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value), 'invalid integer option');
  return integer(Number(value), min, max, 'integer option');
}
async function readEnvelope(path) {
  const stream = path === '-' ? process.stdin : createReadStream(path);
  const bytes = await readBytes(stream, MAX_MESSAGE + 1);
  // Match the main CLI's single-line file convention without relaxing canonical JSON.
  return decode(bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes);
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' && args.length === 0) {
    process.stdout.write(usage);
    return;
  }
  insist(command === 'issue' || command === 'check', 'expected issue or check');
  const common = ['key', 'demand', 'offer'];
  const fields = command === 'issue'
    ? [...common, 'buyer', 'expires-at']
    : [...common, 'seller', 'quote', 'service', 'price', 'expires-by'];
  const required = command === 'issue' ? [...common, 'buyer'] : fields;
  const o = options(args, fields, required);
  const sources = [o.demand, o.offer, ...(command === 'check' ? [o.quote] : [])];
  insist(sources.filter(path => path === '-').length <= 1, 'only one stdin envelope permitted');
  const key = loadKey(o.key);
  const demand = await readEnvelope(o.demand), offer = await readEnvelope(o.offer);
  let result;
  if (command === 'issue') {
    result = createQuote({
      demand, offer, key, buyer: o.buyer,
      ...(o['expires-at'] === undefined ? {} : {
        expiresAt: number(o['expires-at'], 1, Number.MAX_SAFE_INTEGER),
      }),
    });
  } else {
    const quote = await readEnvelope(o.quote);
    const buyer = publicID(key);
    const body = checkQuote(quote, { demand, offer, buyer, seller: o.seller });
    // Explicit caller expectations only; the quote protocol remains unchanged.
    insist(body.service === serviceID(o.service), 'unexpected service');
    insist(body.terms.price === number(o.price, 0, MAX_CREDITS), 'unexpected price');
    insist(body.expiresAt <= number(o['expires-by'], 1, Number.MAX_SAFE_INTEGER), 'expiry outside scope');
    result = { type: 'verified-quote', quoteId: envelopeID(quote), seller: o.seller, ...body };
  }
  process.stdout.write(Buffer.concat([encode(result), Buffer.from('\n')]));
}

try { await main(); }
catch {
  // Never echo an untrusted envelope, a key, a local path or parser exception.
  process.stderr.write('quote-handoff: input or scope rejected; use --help for usage\n');
  process.exitCode = 1;
}
