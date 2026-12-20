import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { sign as edSign } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  clock, createKey, decode, encode, envelopeID, loadKey, MAX_MESSAGE, sign,
} from '../src/protocol.mjs';
import { createQuote } from '../src/quotes.mjs';

const invoke = promisify(execFile);
const entry = fileURLToPath(new URL('../scripts/quote-handoff.mjs', import.meta.url));
const rejected = 'quote-handoff: input or scope rejected; use --help for usage\n';
const line = value => Buffer.concat([encode(value), Buffer.from('\n')]);
const parseLine = bytes => decode(bytes.subarray(0, -1));
async function fixture(t, service = 'inference/mock-v1') {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-quote-handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const buyerFile = join(dir, 'buyer.key'), sellerFile = join(dir, 'seller.key');
  const buyer = createKey(buyerFile), seller = createKey(sellerFile);
  const buyerKey = loadKey(buyerFile), sellerKey = loadKey(sellerFile);
  const issuedAt = clock() - 1, expiresAt = issuedAt + 120;
  const demand = sign('listing', {
    side: 'bid', service, origin: 'http://127.0.0.1:43191',
    details: { requirements: 'Synthetic service requirement' },
    terms: { unit: 'simulated-credit/job', indicativeMax: 5 }, issuedAt, expiresAt,
  }, buyerKey);
  const offer = sign('listing', {
    side: 'offer', service, origin: 'http://127.0.0.1:43192', details: {},
    terms: { unit: 'simulated-credit/job', price: 3 }, issuedAt, expiresAt,
  }, sellerKey);
  const demandFile = join(dir, 'demand.json'), offerFile = join(dir, 'offer.json');
  await writeFile(demandFile, line(demand));
  await writeFile(offerFile, encode(offer)); // Both accepted file conventions.
  const guard = join(dir, 'no-network.mjs');
  await writeFile(guard, [
    "import { Server, Socket } from 'node:net';",
    "import dgram from 'node:dgram';",
    "const refuse = () => { throw new Error('network forbidden in handoff test'); };",
    'Server.prototype.listen = refuse; Socket.prototype.connect = refuse; dgram.createSocket = refuse;',
  ].join('\n'));
  const run = async (args, input = '') => {
    const pending = invoke(process.execPath, ['--import', guard, entry, ...args], {
      timeout: 5000, maxBuffer: 32 * 1024, encoding: 'buffer',
    });
    pending.child.stdin.on('error', () => {});
    pending.child.stdin.end(input);
    return pending;
  };
  const issue = ['issue', '--key', sellerFile, '--buyer', buyer, '--demand', demandFile, '--offer', offerFile];
  const check = ['check', '--key', buyerFile, '--seller', seller, '--demand', demandFile, '--offer', offerFile,
    '--quote', '-', '--service', service, '--price', '3', '--expires-by', String(expiresAt)];
  const quote = createQuote({ demand, offer, buyer, key: sellerKey });
  const file = async (name, bytes) => {
    const path = join(dir, name);
    await writeFile(path, bytes);
    return path;
  };
  const fails = async (args, input = line(quote)) => {
    await assert.rejects(run(args, input), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout.length, 0);
      assert.equal(error.stderr.toString(), rejected);
      return true;
    });
  };
  return { dir, buyer, seller, buyerFile, sellerFile, buyerKey, sellerKey, demand, offer,
    demandFile, offerFile, issue, check, quote, file, run, fails };
}
function replace(args, name, value) {
  const changed = [...args];
  changed[changed.indexOf('--' + name) + 1] = value;
  return changed;
}
function altered(quote, body, key) {
  const { signature, ...unsigned } = quote;
  unsigned.body = { ...unsigned.body, ...body };
  return {
    ...unsigned,
    signature: edSign(null, Buffer.concat([
      Buffer.from('SilkBroad fixed quote v1\n'), encode(unsigned),
    ]), key).toString('base64url'),
  };
}

test('separate seller and buyer CLI processes hand off stdin and files with sockets disabled', async t => {
  for (const service of ['inference/mock-v1', 'text/sha256-v1']) {
    const f = await fixture(t, service);
    assert.notEqual(f.buyer, f.seller);
    // Seller gets the signed demand on stdin; its stdout is the buyer's stdin.
    const issued = await f.run(replace(f.issue, 'demand', '-'), line(f.demand));
    assert.equal(issued.stderr.length, 0);
    const quote = parseLine(issued.stdout);
    assert.equal(quote.publicKey, f.seller);
    const checked = await f.run(f.check, issued.stdout);
    assert.equal(checked.stderr.length, 0);
    const summary = parseLine(checked.stdout);
    assert.deepEqual(summary, {
      type: 'verified-quote', quoteId: envelopeID(quote), seller: f.seller, ...quote.body,
    });
    // Also consume an unadorned canonical quote file, with offer on stdin.
    const quoteFile = await f.file('quote.json', encode(quote));
    const args = replace(replace(f.check, 'quote', quoteFile), 'offer', '-');
    assert.deepEqual(parseLine((await f.run(args, line(f.offer))).stdout), summary);
    // This exact deadline is permitted and can be requested by the seller.
    const deadline = clock() + 15;
    const explicit = await f.run([...f.issue, '--expires-at', String(deadline)]);
    const accepted = await f.run(replace(f.check, 'expires-by', String(deadline)), explicit.stdout);
    assert.equal(parseLine(accepted.stdout).expiresAt, deadline);
  }
});

test('identity pins and buyer ownership cannot be swapped at either CLI boundary', async t => {
  const f = await fixture(t);
  await f.fails(replace(f.issue, 'buyer', f.seller));
  await f.fails(replace(f.issue, 'key', f.buyerFile));
  await f.fails(replace(f.check, 'key', f.sellerFile));
  await f.fails(replace(f.check, 'seller', f.buyer));
});

test('buyer CLI refuses locally unexpected service, exact price or expiry deadline', async t => {
  const f = await fixture(t);
  await f.fails(replace(f.check, 'service', 'text/sha256-v1'));
  await f.fails(replace(f.check, 'price', '2'));
  await f.fails(replace(f.check, 'price', '4'));
  await f.fails(replace(f.check, 'expires-by', String(f.quote.body.expiresAt - 1)));
  await f.fails(replace(f.check, 'service', 'invalid-service'));
  for (const bad of ['-1', '3.0', '03', '1e1', '1000001', '9007199254740992']) {
    await f.fails(replace(f.check, 'price', bad));
  }
});

test('signed service, price and expiry mutations still fail the unchanged quote verifier', async t => {
  const f = await fixture(t);
  for (const body of [
    { service: 'text/sha256-v1' },
    { terms: { unit: 'simulated-credit/job', price: 4 } },
    { expiresAt: f.quote.body.issuedAt + 31 },
    { expiresAt: f.offer.body.expiresAt + 1 },
    { issuedAt: f.quote.body.issuedAt + 120 },
  ]) await f.fails(f.check, line(altered(f.quote, body, f.sellerKey)));
  const unsignedTamper = { ...f.quote, body: { ...f.quote.body, buyer: f.seller } };
  await f.fails(f.check, line(unsignedTamper));
  await f.fails([...f.issue, '--expires-at', String(f.offer.body.expiresAt + 1)]);
});

test('expired quotes and substituted demand or offer files cannot pass the handoff', async t => {
  const f = await fixture(t);
  const past = clock() - 60;
  const oldDemand = sign('listing', { ...f.demand.body, issuedAt: past }, f.buyerKey);
  const oldOffer = sign('listing', { ...f.offer.body, issuedAt: past }, f.sellerKey);
  const oldQuote = createQuote({ demand: oldDemand, offer: oldOffer, buyer: f.buyer, key: f.sellerKey, now: past });
  const args = replace(replace(f.check, 'demand', await f.file('old-demand.json', encode(oldDemand))),
    'offer', await f.file('old-offer.json', encode(oldOffer)));
  await f.fails(args, line(oldQuote));
  const newDemand = sign('listing', {
    ...f.demand.body, details: { requirements: 'A different synthetic requirement' },
  }, f.buyerKey);
  await f.fails(replace(f.check, 'demand', await f.file('new-demand.json', encode(newDemand))));
  const newOffer = sign('listing', {
    ...f.offer.body, terms: { unit: 'simulated-credit/job', price: 4 },
  }, f.sellerKey);
  await f.fails(replace(f.check, 'offer', await f.file('new-offer.json', encode(newOffer))));
});

test('canonical input bounds, strict options and error output hold at the process boundary', async t => {
  const f = await fixture(t);
  for (const raw of [
    Buffer.from(JSON.stringify(f.quote)),
    Buffer.from('{"kind":"quote","kind":"quote"}'),
    Buffer.concat([line(f.quote), Buffer.from('\n')]),
    Buffer.from([0xff]),
    Buffer.alloc(MAX_MESSAGE + 2, 32),
  ]) await f.fails(f.check, raw);
  const large = await f.file('oversized.json', Buffer.alloc(MAX_MESSAGE + 2, 32));
  await f.fails(replace(f.check, 'quote', large));
  await f.fails(replace(f.issue, 'demand', large));
  await f.fails(replace(f.check, 'offer', '-')); // Two stdin sources.
  await f.fails([...f.check, '--price', '3']); // Duplicated option.
  await f.fails([...f.check, '--now', '1000']); // No peer-supplied verification clock.
  await f.fails(f.check.slice(0, -2)); // Required expiry scope is absent.
  await f.fails(['unknown-command']);
  const privateBytes = await readFile(f.buyerFile);
  await f.fails(f.check, privateBytes); // Generic error never reflects input bytes.
  const help = await f.run(['--help']);
  assert.match(help.stdout.toString(), /Local signed quote handoff/);
  assert.equal(help.stderr.length, 0);
});
