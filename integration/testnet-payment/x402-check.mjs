// Plain x402 endpoint: payment required, local EIP-3009 checks, journaling, settlement with validAfter, CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { PaymentJournal, typedAuthorization } from './exact.mjs';
import { settler } from './settle.mjs';
import { startX402 } from './x402.mjs';

const token = '0x4ed1ff679e295d36aF42a40087878bCE203062AC';
const terms = { chainId: 84532, token, name: 'SilkBroad Test Dollar', version: '2', atoms: 2000 };
const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey());
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64');
const unb64 = t => JSON.parse(Buffer.from(t, 'base64').toString('utf8'));
const now = () => Math.floor(Date.now() / 1000);

const echo = {
  service: 'text/echo-v1',
  validate(input) { if (typeof input?.text !== 'string') throw new Error('expected { text }'); },
  async *run(input) {
    if (input.text === 'fail') throw new Error('boom');
    yield JSON.stringify({ echo: input.text });
  },
};

// What an x402 client does with the 402 answer: sign a TransferWithAuthorization for accepts[0].
async function pay(accepts, { from = buyer, value = accepts.amount, to = accepts.payTo, v1 = false } = {}) {
  const nonce = '0x' + randomBytes(32).toString('hex');
  const authorization = { from: from.address, to, value: String(value), validAfter: String(now() - 600),
    validBefore: String(now() + accepts.maxTimeoutSeconds), nonce };
  const signature = await from.signTypedData(typedAuthorization({ chainId: Number(accepts.network.split(':')[1]), token: accepts.asset,
    name: accepts.extra.name, version: accepts.extra.version, from: from.address, to, atoms: Number(value),
    validAfter: Number(authorization.validAfter), validBefore: Number(authorization.validBefore), nonce }));
  const payload = { signature, authorization };
  return v1 ? { 'x-payment': b64({ x402Version: 1, scheme: 'exact', network: 'base-sepolia', payload }) }
    : { 'payment-signature': b64({ x402Version: 2, accepted: accepts, payload }) };
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-x402-'));
  const journal = new PaymentJournal(join(dir, 'journal.sqlite'));
  const server = await startX402({ connector: echo, journal, terms: { ...terms, payTo: seller.address } });
  t.after(async () => { await server.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = (body, headers = {}) => fetch(server.resourceUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  return { journal, server, post };
}

test('x402: unpaid call gets 402 with exact requirements; a signed authorization buys one call', async t => {
  const { journal, server, post } = await setup(t);
  assert.equal(server.resourceUrl, server.origin + '/text/echo-v1');
  const unpaid = await post({ text: 'hi' });
  assert.equal(unpaid.status, 402);
  const required = unb64(unpaid.headers.get('payment-required'));
  assert.deepEqual(await unpaid.json(), required);
  const [accepts] = required.accepts;
  assert.deepEqual(accepts, { scheme: 'exact', network: 'eip155:84532', amount: '2000', asset: token, payTo: seller.address,
    maxTimeoutSeconds: 300, extra: { name: 'SilkBroad Test Dollar', version: '2' } });
  assert.equal(required.resource.url, server.resourceUrl);

  const headers = await pay(accepts);
  const paid = await post({ text: 'hi' }, headers);
  assert.equal(paid.status, 200);
  assert.deepEqual(await paid.json(), { service: 'text/echo-v1', output: { echo: 'hi' } });
  const receipt = unb64(paid.headers.get('payment-response'));
  assert.deepEqual(receipt, { success: true, transaction: '', network: 'eip155:84532', payer: buyer.address, amount: '2000' });
  const [row] = journal.all();
  assert.equal(row.state, 'delivered');
  assert.equal(row.payer, buyer.address);
  assert.equal(row.payee, seller.address);
  assert.equal(row.atoms, 2000);
  assert.equal('0x' + row.job_id, row.nonce);
  assert.ok(journal.validAfterOf(row.job_id) > 0);

  // The same authorization cannot buy a second call.
  const again = await post({ text: 'hi' }, headers);
  assert.equal(again.status, 402);
  assert.match((await again.json()).error, /already used/);

  // v1 clients (X-PAYMENT) work too; the discovery document lists the same requirements.
  const v1 = await post({ text: 'v1' }, await pay(accepts, { v1: true }));
  assert.equal(v1.status, 200);
  assert.ok(v1.headers.get('x-payment-response'));
  assert.deepEqual((await (await fetch(server.origin + '/')).json()).accepts, [accepts]);
});

test('x402: refuses wrong amount, payee or signer; bad input is refused before payment; failed jobs are never charged', async t => {
  const { journal, post } = await setup(t);
  const [accepts] = unb64((await post({ text: 'x' })).headers.get('payment-required')).accepts;
  const other = privateKeyToAccount(generatePrivateKey());
  for (const [headers, error] of [
    [await pay(accepts, { value: 1999 }), /exactly 2000/],
    [await pay(accepts, { to: other.address }), /pays someone else/],
    [await pay({ ...accepts, amount: '1999' }), /does not accept/],
  ]) {
    const res = await post({ text: 'x' }, headers);
    assert.equal(res.status, 402);
    assert.match((await res.json()).error, error);
  }
  // Signature by someone other than `from`.
  const forged = unb64((await pay(accepts, { from: other }))['payment-signature']);
  forged.payload.authorization.from = buyer.address;
  const res = await post({ text: 'x' }, { 'payment-signature': b64(forged) });
  assert.equal(res.status, 402);
  assert.match((await res.json()).error, /not signed by payer/);

  const bad = await post({ nope: 1 }, await pay(accepts));
  assert.equal(bad.status, 400);
  assert.equal(journal.all().length, 0);

  const failed = await post({ text: 'fail' }, await pay(accepts));
  assert.equal(failed.status, 502);
  assert.deepEqual(journal.all().map(r => r.state), ['signed']);
});

test('x402: a body-less probe, GET or HEAD gets the 402; GET /openapi.json describes the paid operation for directories', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-x402-'));
  const journal = new PaymentJournal(join(dir, 'journal.sqlite'));
  const inputSchema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  const outputSchema = { type: 'object', properties: { echo: { type: 'string' } } };
  const server = await startX402({ connector: echo, journal, terms: { ...terms, payTo: seller.address }, description: 'Echo',
    resourceUrl: 'https://seller.example/x402/text/echo-v1', inputSchema, outputSchema });
  t.after(async () => { await server.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const probe = await fetch(server.origin + '/x402/text/echo-v1', { method: 'POST' });
  assert.equal(probe.status, 402);
  assert.equal(unb64(probe.headers.get('payment-required')).accepts[0].amount, '2000');
  for (const method of ['GET', 'HEAD']) {
    const res = await fetch(server.origin + '/x402/text/echo-v1', { method });
    assert.equal(res.status, 402, method);
    const required = unb64(res.headers.get('payment-required'));
    assert.equal(required.accepts[0].amount, '2000');
    assert.ok(required.extensions.bazaar, method + ' 402 carries the Bazaar extension');
    if (method === 'GET') assert.equal((await res.json()).x402Version, 2);
  }
  assert.equal((await fetch(server.origin + '/x402/text/other', { method: 'GET' })).status, 404);
  const manifest = await (await fetch(server.origin + '/.well-known/x402')).json();
  assert.deepEqual(manifest.resources.map(r => [r.resource, r.method, r.accepts[0].amount]),
    [['https://seller.example/x402/text/echo-v1', 'POST', '2000']]);
  const doc = await (await fetch(server.origin + '/openapi.json')).json();
  assert.equal(doc.openapi, '3.1.0');
  const op = doc.paths['/x402/text/echo-v1'].post;
  assert.deepEqual(op['x-payment-info'], { price: { mode: 'fixed', currency: 'USD', amount: '0.002' }, protocols: [{ x402: {} }] });
  assert.deepEqual(op.requestBody.content['application/json'].schema, inputSchema);
  assert.deepEqual(op.responses[200].content['application/json'].schema.properties.output, outputSchema);
  assert.equal(journal.all().length, 0);
});

test('x402: settlement submits the payer-chosen nonce and validAfter', async t => {
  const { journal, post } = await setup(t);
  const [accepts] = unb64((await post({ text: 'x' })).headers.get('payment-required')).accepts;
  const headers = await pay(accepts);
  const { authorization } = unb64(headers['payment-signature']).payload;
  assert.equal((await post({ text: 'x' }, headers)).status, 200);
  const calls = [];
  const pub = {
    getChainId: async () => 84532,
    readContract: async () => false,
    simulateContract: async request => { calls.push(request); },
    getTransactionCount: async () => 0,
  };
  const wallet = { writeContract: async () => '0x' + 'ee'.repeat(32) };
  await settler({ journal, account: seller, chainId: 84532, token, pub, wallet }).tick();
  assert.equal(calls.length, 1);
  const [from, to, value, validAfter, validBefore, nonce] = calls[0].args;
  assert.deepEqual([from, to, value, validAfter, validBefore, nonce], [buyer.address, seller.address, 2000n,
    BigInt(authorization.validAfter), BigInt(authorization.validBefore), authorization.nonce]);
  assert.equal(journal.all()[0].state, 'submitted');
});

test('settler submits payments to a channel split, and leaves other payees alone', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-x402-split-'));
  const journal = new PaymentJournal(join(dir, 'journal.sqlite'));
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const [split, other] = [1, 2].map(() => privateKeyToAccount(generatePrivateKey()).address);
  for (const [i, payee] of [split, seller.address, other].entries()) {
    const jobId = String(i).repeat(64);
    journal.sign({ jobId, chainId: 84532, token, payer: buyer.address, payee, atoms: 2000, validBefore: now() + 300,
      signature: '0x' + '11'.repeat(64) + '1b', nonce: '0x' + jobId, validAfter: 0 });
    journal.advance(jobId, 'delivered', { receipt_id: 'r' + i });
  }
  const paid = [];
  const pub = { getChainId: async () => 84532, readContract: async () => false, simulateContract: async () => {}, getTransactionCount: async () => 0 };
  const wallet = { writeContract: async request => { paid.push(request.args[1]); return '0x' + String(paid.length).repeat(64); } };
  await settler({ journal, account: seller, payee: split, chainId: 84532, token, pub, wallet }).tick();
  assert.deepEqual(paid.sort(), [split, seller.address].sort());
});

test('silkbroad x402 CLI sells a connector-cmd connector over x402', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-x402-cli-'));
  const wallet = join(dir, 'seller.evmkey');
  writeFileSync(wallet, generatePrivateKey() + '\n');
  const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
  const connector = fileURLToPath(new URL('../../examples/connectors/word_count.py', import.meta.url));
  const child = spawn(process.execPath, [cli, 'x402', '--offer', '2', '--connector-cmd', 'python3 ' + connector,
    '--pay', 'base-sepolia', '--pay-token', token, '--pay-wallet', wallet, '--pay-journal', join(dir, 'j.sqlite')],
  { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { child.kill('SIGTERM'); rmSync(dir, { recursive: true, force: true }); });
  const ready = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => {
      out += d;
      const line = out.split('\n').find(l => l.includes('x402-listening'));
      if (line) resolve(JSON.parse(line));
    });
    child.once('exit', code => reject(new Error('exited ' + code + ': ' + out)));
  });
  assert.equal(ready.service, 'text/word-count-v1');
  assert.equal(ready.atoms, 2000);
  const post = headers => fetch(ready.resource, { method: 'POST', headers, body: JSON.stringify({ text: 'one two three' }) });
  const unpaid = await post({});
  assert.equal(unpaid.status, 402);
  const [accepts] = unb64(unpaid.headers.get('payment-required')).accepts;
  assert.equal(accepts.payTo, ready.payTo);
  const paid = await post(await pay(accepts));
  assert.equal(paid.status, 200);
  assert.deepEqual((await paid.json()).output, { words: 3 });
});

test('silkbroad x402 refuses mainnet without --pay-mainnet', async () => {
  const cli = fileURLToPath(new URL('../../src/cli.mjs', import.meta.url));
  const child = spawn(process.execPath, [cli, 'x402', '--offer', '2', '--connector-cmd', 'true', '--pay', 'base',
    '--pay-token', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', '--pay-wallet', '/nonexistent', '--pay-journal', '/nonexistent'],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.notEqual(code, 0);
  assert.match(err, /add --pay-mainnet/);
});
