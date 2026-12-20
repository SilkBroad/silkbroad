// Reselling an x402 endpoint (#280): the x402 client pays our own x402 server end to end, and `serve --resell-x402`
// sells that endpoint as a SilkBroad offer.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { makeJob, requestJob } from '../../src/buyer.mjs';
import { publicID } from '../../src/protocol.mjs';
import { getJSON, LISTINGS } from '../../src/transport.mjs';
import { cli, ports, start, stopNodes } from '../../support/local-demo.mjs';
import { PaymentJournal } from './exact.mjs';
import { startX402 } from './x402.mjs';
import { chooseRequirement, payX402, queryUrl, x402UpstreamConnector } from './x402-upstream.mjs';

const token = '0x4ed1ff679e295d36aF42a40087878bCE203062AC';
const reseller = privateKeyToAccount(generatePrivateKey());
const upstreamSeller = privateKeyToAccount(generatePrivateKey());

const echo = {
  service: 'text/echo-v1',
  validate(input) { if (typeof input?.text !== 'string') throw new Error('expected { text }'); },
  async *run(input) { yield JSON.stringify({ echo: input.text }); },
};

async function upstream(t, atoms = 2000) {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-x402-upstream-'));
  const journal = new PaymentJournal(join(dir, 'journal.sqlite'));
  const server = await startX402({ connector: echo, journal,
    terms: { chainId: 84532, token, name: 'SilkBroad Test Dollar', version: '2', atoms, payTo: upstreamSeller.address } });
  t.after(async () => { await server.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, journal, dir };
}

test('payX402 pays an x402 endpoint once and gets its answer; the upstream journals our authorization', async t => {
  const { server, journal } = await upstream(t);
  const result = await payX402({ url: server.resourceUrl, body: { text: 'hi' }, account: reseller, maxAtoms: 2000 });
  assert.equal(result.status, 200);
  assert.deepEqual(result.output, { service: 'text/echo-v1', output: { echo: 'hi' } });
  assert.deepEqual(result.paid, { atoms: 2000, payTo: upstreamSeller.address, network: 'eip155:84532', asset: token });
  assert.equal(result.receipt.payer, reseller.address);
  const [row] = journal.all();
  assert.equal(row.state, 'delivered');
  assert.equal(row.payer, reseller.address);
  assert.equal(row.atoms, 2000);
});

// Our x402 server takes POST only; this fetch plays a GET upstream in front of it: it checks each call is a GET
// without a body and forwards the query parameters as the JSON body, so the real server still checks our payment.
function getFront(server, calls) {
  return async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.body, undefined);
    assert.equal(init.headers['content-type'], undefined);
    const { origin, pathname, searchParams } = new URL(url);
    calls.push(url);
    assert.equal(origin + pathname, server.resourceUrl);
    return fetch(server.resourceUrl, { method: 'POST', signal: init.signal,
      headers: { ...init.headers, 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(searchParams)) });
  };
}

test('payX402 pays a GET endpoint with the input as query parameters', async t => {
  const { server, journal } = await upstream(t);
  const calls = [];
  const result = await payX402({ url: server.resourceUrl, method: 'GET', body: { text: 'q&a' }, account: reseller, maxAtoms: 2000,
    fetch: getFront(server, calls) });
  assert.deepEqual(result.output, { service: 'text/echo-v1', output: { echo: 'q&a' } });
  assert.equal(calls.length, 2, 'one unpaid call for the 402, one paid retry');
  assert.equal(new URL(calls[1]).searchParams.get('text'), 'q&a');
  assert.equal(journal.all()[0].payer, reseller.address);
});

test('queryUrl keeps the URL query, takes flat values only', () => {
  assert.equal(queryUrl('https://a.example/p?x=1', { y: 2, z: true, s: 'a b' }), 'https://a.example/p?x=1&y=2&z=true&s=a+b');
  assert.throws(() => queryUrl('https://a.example/p', { n: { deep: 1 } }), /n is not/);
  assert.throws(() => queryUrl('https://a.example/p', { n: null }), /n is not/);
  assert.throws(() => queryUrl('https://a.example/p', { big: 'x'.repeat(9000) }), /over 8192/);
});

test('the GET resale connector validates input before paying', async t => {
  const { server } = await upstream(t);
  const calls = [];
  const connector = x402UpstreamConnector({ url: server.resourceUrl, method: 'GET', service: 'text/echo-v1', account: reseller,
    maxAtoms: 2000, fetch: getFront(server, calls) });
  assert.throws(() => connector.validate({ text: ['nested'] }), /strings, numbers or booleans/);
  const pieces = [];
  for await (const piece of connector.run({ text: 'via GET' })) pieces.push(piece);
  assert.deepEqual(pieces, ['{"echo":"via GET"}']);
  assert.throws(() => x402UpstreamConnector({ url: server.resourceUrl, method: 'PUT', service: 's', account: reseller, maxAtoms: 1 }), /POST or GET/);
});

test('payX402 refuses to pay more than the cap and signs nothing', async t => {
  const { server, journal } = await upstream(t, 5000);
  await assert.rejects(payX402({ url: server.resourceUrl, body: { text: 'hi' }, account: reseller, maxAtoms: 4999 }), /at most 4999 atoms/);
  assert.equal(journal.all().length, 0);
});

test('chooseRequirement takes the cheapest exact option on Base, skips other chains, v1 names and bad entries', () => {
  const a = (network, amount, extra = { name: 'USD Coin', version: '2' }) => ({ scheme: 'exact', network, amount, extra,
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', payTo: '0x1111111111111111111111111111111111111111', maxTimeoutSeconds: 99999 });
  const pick = chooseRequirement({ accepts: [a('eip155:1', '1'), a('eip155:8453', '3000'), { scheme: 'upto' },
    { ...a('base', undefined), maxAmountRequired: '2500' }, a('eip155:8453', '10', {})] }, { maxAtoms: 4000 });
  assert.equal(pick.atoms, 2500);
  assert.equal(pick.chainId, 8453);
  assert.equal(pick.seconds, 3600);
  assert.throws(() => chooseRequirement({ accepts: [a('eip155:8453', '3000')] }, { maxAtoms: 4000, assets: [token] }), /no payment we accept/);
  assert.throws(() => chooseRequirement({}, { maxAtoms: 1 }), /no accepts/);
});

test('the resale connector unwraps the upstream answer and wants https', async t => {
  const { server } = await upstream(t);
  const connector = x402UpstreamConnector({ url: server.resourceUrl, service: 'text/echo-v1', account: reseller, maxAtoms: 2000 });
  assert.throws(() => connector.validate([]), /JSON object/);
  const pieces = [];
  for await (const piece of connector.run({ text: 'yo' })) pieces.push(piece);
  assert.deepEqual(pieces, ['{"echo":"yo"}']);
  assert.throws(() => x402UpstreamConnector({ url: 'http://example.com/x', service: 'text/echo-v1', account: reseller, maxAtoms: 1 }), /https/);
});

test('serve --resell-x402 sells an x402 endpoint as a SilkBroad offer', async t => {
  const { server, journal, dir } = await upstream(t);
  const children = [];
  t.after(() => stopNodes(children));
  const wallet = join(dir, 'reseller.evmkey');
  writeFileSync(wallet, generatePrivateKey() + '\n');
  const sellerKey = join(dir, 'seller.key');
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const [sellerID, [addr]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const flags = ['--resell-x402', server.resourceUrl, '--resell-service', 'text/echo-v1', '--resell-wallet', wallet, '--resell-max', '2000'];
  await assert.rejects(cli('serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '1', ...flags), /must cover --resell-max/);
  await assert.rejects(cli('serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '2', ...flags.slice(0, 2)), /needs --resell-service/);
  await assert.rejects(cli('serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '2', ...flags, '--resell-method', 'PUT'), /POST or GET/);
  await assert.rejects(cli('serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '2', '--resell-method', 'GET'), /needs --resell-x402/);
  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '3', '--peer', publicID(buyer) + '@http://127.0.0.1:9', ...flags);
  const origin = 'http://' + addr;
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'text/echo-v1');
  assert.equal(JSON.stringify(offer).includes(server.origin), false, 'the upstream URL is not advertised');
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 3, { text: 'through SilkBroad' }));
  assert.equal(result.output, '{"echo":"through SilkBroad"}');
  assert.equal(journal.all().length, 1);
});

test('serve --resell-catalog sells several x402 endpoints beside the main offer, each at its own price', async t => {
  const first = await upstream(t, 1000);
  const second = await upstream(t, 3000);
  const children = [];
  t.after(() => stopNodes(children));
  const wallet = join(first.dir, 'reseller.evmkey');
  writeFileSync(wallet, generatePrivateKey() + '\n');
  const sellerKey = join(first.dir, 'seller.key');
  const catalog = join(first.dir, 'catalog.json');
  const write = list => writeFileSync(catalog, JSON.stringify(list));
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const [sellerID, [addr]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const base = ['serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '1'];
  write([{ service: 'text/echo-v1', url: first.server.resourceUrl, max: 1000, offer: 2 }]);
  await assert.rejects(cli(...base, '--resell-catalog', catalog), /needs --resell-wallet/);
  await assert.rejects(cli(...base, '--resell-catalog', catalog, '--resell-wallet', wallet, '--open-admission'), /needs --pay/);
  await assert.rejects(cli(...base, '--resell-wallet', wallet), /needs --resell-x402 or --resell-catalog/);
  write([{ service: 'text/echo-v1', url: first.server.resourceUrl, max: 3000, offer: 2 }]);
  await assert.rejects(cli(...base, '--resell-catalog', catalog, '--resell-wallet', wallet), /must cover max/);
  write([{ service: 'Echo', url: first.server.resourceUrl, max: 1000, offer: 2 }]);
  await assert.rejects(cli(...base, '--resell-catalog', catalog, '--resell-wallet', wallet), /service must look like/);
  write([{ service: 'mock/echo-v1', url: first.server.resourceUrl, max: 1000, offer: 2 },
    { service: 'mock/echo-v1', url: second.server.resourceUrl, max: 3000, offer: 4 }]);
  await assert.rejects(cli(...base, '--resell-catalog', catalog, '--resell-wallet', wallet), /listed twice/);

  write([{ service: 'text/echo-v1', url: first.server.resourceUrl, max: 1000, offer: 2 },
    { service: 'text/loud-v1', url: second.server.resourceUrl, method: 'POST', max: 3000, offer: 4 }]);
  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '1', '--peer', publicID(buyer) + '@http://127.0.0.1:9',
    '--resell-catalog', catalog, '--resell-wallet', wallet);
  const origin = 'http://' + addr;
  const listed = await getJSON(origin, LISTINGS);
  const by = Object.fromEntries(listed.map(offer => [offer.body.service, offer]));
  assert.equal(listed.length, 3, 'main offer plus one offer per catalog entry');
  assert.equal(by['text/echo-v1'].body.terms.price, 2);
  assert.equal(by['text/loud-v1'].body.terms.price, 4);
  assert.equal(JSON.stringify(listed).includes('127.0.0.1:' + new URL(first.server.resourceUrl).port + '/'), false, 'upstream URLs stay private');
  const one = await requestJob({ id: sellerID, origin }, by['text/echo-v1'], makeJob(by['text/echo-v1'], buyer, 2, { text: 'first' }));
  assert.equal(one.output, '{"echo":"first"}');
  const two = await requestJob({ id: sellerID, origin }, by['text/loud-v1'], makeJob(by['text/loud-v1'], buyer, 4, { text: 'second' }));
  assert.equal(two.output, '{"echo":"second"}');
  assert.equal(first.journal.all().length, 1);
  assert.equal(second.journal.all().length, 1);
  // The main offer still runs its own adapter, and a catalog upstream's input rules still apply.
  const main = Object.values(by).find(offer => !['text/echo-v1', 'text/loud-v1'].includes(offer.body.service));
  assert.equal(main.body.terms.price, 1);
  await assert.rejects(requestJob({ id: sellerID, origin }, by['text/echo-v1'], makeJob(by['text/echo-v1'], buyer, 2, ['not', 'an', 'object'])), /invalid_service_input|400/);
  assert.equal(first.journal.all().length, 1, 'refused input pays no upstream');
});
