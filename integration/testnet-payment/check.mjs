import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTestClient, createWalletClient, encodeAbiParameters, encodeEventTopics, http, publicActions } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { generateKeyPairSync } from 'node:crypto';
import { PaymentJournal, TOKEN_ABI, checkAuthorization, escrowIdOf, escrowTerms, paymentNonce, typedAuthorization, typedVerdict } from './exact.mjs';
import { buyEscrowPayment, buyPayment, escrowOutcomes, resolve, servePayment, settledFirst, verdictSigner } from './cli.mjs';
import { recoverTypedDataAddress } from 'viem';
import { settler } from './settle.mjs';
import { readVerdict } from './escrow.mjs';
import { buyerEscrowPayment, buyerMeteredPayment, buyerPayment, paymentDetails, sellerMeteredPayment, sellerPayment } from './wire.mjs';
import { makeJob, requestJob } from '../../src/buyer.mjs';
import { startNode } from '../../src/node.mjs';
import { exchange, getJSON, JOBS, LISTINGS, readJSON } from '../../src/transport.mjs';
import { envelopeID, publicID, sha256, sign, verify } from '../../src/protocol.mjs';
import { reviewInput, reviewService } from '../../src/review-service.mjs';
import { toAdapter } from '../../src/connectors.mjs';

const jobId = 'ab'.repeat(32);
const token = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const payer = privateKeyToAccount(generatePrivateKey());
const payee = privateKeyToAccount(generatePrivateKey());
const terms = { chainId: 84532, token, name: 'USDC', version: '2', from: payer.address, to: payee.address,
  atoms: 3000, validAfter: 0, validBefore: 2_000_000_000, jobId };

test('authorization binds job, payee, amount, token and chain', async () => {
  const signature = await payer.signTypedData(typedAuthorization(terms));
  await checkAuthorization(terms, signature, 1_900_000_000);
  for (const change of [{ jobId: 'cd'.repeat(32) }, { to: payer.address }, { atoms: 3001 }, { chainId: 8453 },
    { token: payee.address }, { from: payee.address }]) {
    await assert.rejects(checkAuthorization({ ...terms, ...change }, signature, 1_900_000_000), /not signed by payer/);
  }
  await assert.rejects(checkAuthorization(terms, signature, 1_999_999_990), /window/);
  assert.notEqual(paymentNonce(jobId), paymentNonce('cd'.repeat(32)));
});

test('journal keeps one forward-only record per job across restarts', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'silkbroad-pay-')), 'journal.sqlite');
  let journal = new PaymentJournal(file);
  const record = { jobId, chainId: 84532, token, payer: payer.address, payee: payee.address, atoms: 3000,
    validBefore: 2_000_000_000, signature: '0x00' };
  journal.sign(record);
  assert.throws(() => journal.sign(record), /UNIQUE|constraint/);
  assert.throws(() => journal.advance(jobId, 'submitted', { tx_hash: '0x01' }), /advance one step/);
  journal.advance(jobId, 'delivered', { receipt_id: 'ef'.repeat(32) });
  journal.close();
  journal = new PaymentJournal(file);
  assert.equal(journal.pending().length, 1);
  journal.advance(jobId, 'submitted', { tx_hash: '0x01' });
  journal.advance(jobId, 'finalized', { block_number: 7, block_hash: '0x02' });
  assert.throws(() => journal.advance(jobId, 'finalized', { block_number: 7, block_hash: '0x02' }), /advance one step/);
  assert.equal(journal.pending().length, 0);
  assert.equal(journal.all().length, 1);
  journal.close();
});

test('over the wire: seller verifies and journals the buyer\'s authorization, refuses replay and underpayment', async t => {
  const file = join(mkdtempSync(join(tmpdir(), 'silkbroad-wire-')), 'seller.sqlite');
  const journal = new PaymentJournal(file);
  t.after(() => journal.close());
  const details = paymentDetails({ chainId: 84532, token, name: 'USDC', version: '2', payTo: payee.address, atomsPerCredit: 1000 });
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const hook = sellerPayment({ details, journal });
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, payment: hook,
    peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }] });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  const pay = buyerPayment({ account: payer, chainId: 84532, token, maxAtoms: 3000 });

  // Underpayment: an authorization signed for a cheaper price is refused before any work.
  const cheap = { ...offer, body: { ...offer.body, terms: { ...offer.body.terms, price: 2 } } };
  const job0 = makeJob(offer, buyerKey, 3, { prompt: 'x' });
  const under = await exchange(seller.origin, JOBS, { method: 'POST', payload: job0,
    headers: { 'x-silkbroad-payment': await pay(cheap, job0, envelopeID(job0)) } });
  assert.equal(under.statusCode, 402);
  assert.equal((await readJSON(under)).error, 'invalid_payment');
  assert.equal(journal.all().length, 0);

  const job = makeJob(offer, buyerKey, 3, { prompt: 'paid hello' });
  const { receipt } = await requestJob(peer, offer, job, undefined, undefined, pay);
  assert.equal(verify(receipt, 'receipt', seller.id).settlement, 'exact-eip3009');
  const [row] = journal.all();
  assert.deepEqual([row.job_id, row.state, row.receipt_id, row.atoms, row.payer, row.payee],
    [envelopeID(job), 'delivered', envelopeID(receipt), 3000, payer.address, payee.address]);

  // Replay of the same authorization after a seller restart (new process state, same journal) is refused.
  const header = await pay(offer, job, envelopeID(job));
  await assert.rejects(sellerPayment({ details, journal }).authorize({ jobId: envelopeID(job), offer, header }), /already paid/);
  assert.equal(journal.all().length, 1);

  // The buyer refuses to pay a different token or above its ceiling.
  await assert.rejects(buyerPayment({ account: payer, chainId: 84532, token: payee.address, maxAtoms: 3000 })(offer, job, envelopeID(job)), /different chain or token/);
  await assert.rejects(buyerPayment({ account: payer, chainId: 84532, token, maxAtoms: 2999 })(offer, job, envelopeID(job)), /ceiling/);
});

test('batched: one authorization prepays several jobs, later jobs draw credit, failures give it back (#66)', async t => {
  const file = join(mkdtempSync(join(tmpdir(), 'silkbroad-batch-')), 'seller.sqlite');
  let journal = new PaymentJournal(file);
  t.after(() => journal.close());
  const details = paymentDetails({ chainId: 84532, token, name: 'USDC', version: '2', payTo: payee.address, atomsPerCredit: 1000, prepayJobs: 3 });
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, payment: sellerPayment({ details, journal }),
    peers: [buyerKey, otherKey].map(k => ({ id: publicID(k), origin: 'http://127.0.0.1:9' })) });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  assert.equal(offer.body.details.payment.prepayJobs, 3);
  const store = new Map();
  const credit = { get: k => store.get(k), set: (k, v) => store.set(k, v), delete: k => store.delete(k) };
  const pay = buyerPayment({ account: payer, chainId: 84532, token, maxAtoms: 3000, batch: 5, credit });
  const run = (key = buyerKey, p = pay) => requestJob(peer, offer, makeJob(offer, key, 3, { prompt: 'batched' }), undefined, undefined, p);

  // Five jobs at batch 5 capped to the offer's 3: two authorizations (9,000 atoms each) pay for six jobs' worth.
  for (let i = 0; i < 5; i++) await run();
  const rows = journal.all();
  assert.deepEqual(rows.map(r => [r.atoms, r.state]), [[9000, 'delivered'], [9000, 'delivered']]);
  assert.equal(journal.credit(publicID(buyerKey)), 3000);
  assert.equal([...store.values()][0], 3000);

  // A different buyer key cannot spend that credit, even with a hand-made credit header.
  const creditHeader = Buffer.from(JSON.stringify({ credit: true })).toString('base64url');
  const stolen = makeJob(offer, otherKey, 3, { prompt: 'free?' });
  const refused = await exchange(seller.origin, JOBS, { method: 'POST', payload: stolen, headers: { 'x-silkbroad-payment': creditHeader } });
  assert.equal(refused.statusCode, 402);
  assert.equal(journal.credit(publicID(buyerKey)), 3000);

  // A credit job that is authorized but not delivered gives its credit back.
  const hook = sellerPayment({ details, journal });
  const job = makeJob(offer, buyerKey, 3, { prompt: 'x' });
  await hook.authorize({ job, jobId: envelopeID(job), offer, header: creditHeader });
  assert.equal(journal.credit(publicID(buyerKey)), 0);
  await hook.released({ jobId: envelopeID(job) });
  assert.equal(journal.credit(publicID(buyerKey)), 3000);
  // So does a crash: reservations are dropped when the journal reopens.
  await hook.authorize({ job, jobId: envelopeID(job), offer, header: creditHeader });
  journal.close();
  journal = new PaymentJournal(file);
  assert.equal(journal.credit(publicID(buyerKey)), 3000);

  // A seller that offers no batching refuses prepay and credit headers; the buyer then pays per job.
  const plain = sellerPayment({ details: paymentDetails({ ...details, prepayJobs: undefined }), journal });
  await assert.rejects(plain.authorize({ job, jobId: envelopeID(job), offer, header: creditHeader }), /no prepaid credit/);
  const plainOffer = { ...offer, body: { ...offer.body, details: { ...offer.body.details, payment: paymentDetails({ ...details, prepayJobs: undefined }) } } };
  const header = JSON.parse(Buffer.from(await pay(plainOffer, job, envelopeID(job)), 'base64url'));
  assert.equal(header.jobs, undefined);
  // A failed job drops the buyer's view of its credit (bounded loss, never a double charge).
  const job2 = makeJob(offer, buyerKey, 3, { prompt: 'y' });
  assert.deepEqual(JSON.parse(Buffer.from(await pay(offer, job2, envelopeID(job2)), 'base64url')), { credit: true });
  pay.outcome(envelopeID(job2), false);
  assert.equal(store.size, 0);
});

test('metered: one deposit pays several metered jobs, each spends only its receipt charge (#104, #106)', async t => {
  const journal = new PaymentJournal(join(mkdtempSync(join(tmpdir(), 'silkbroad-metered-')), 'seller.sqlite'));
  t.after(() => journal.close());
  const details = paymentDetails({ chainId: 84532, token, name: 'USDC', version: '2', payTo: payee.address, atomsPerCredit: 1000, maxDeposit: 5000 });
  assert.throws(() => paymentDetails({ ...details, prepayJobs: 3 }), /deposits for metered/);
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const hook = sellerMeteredPayment({ details, journal });
  await assert.rejects(startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 2, per: 'second', payment: sellerPayment({ details: paymentDetails({ ...details, maxDeposit: undefined }), journal }) }), /metering payment hook/);
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 2, per: 'job', payment: hook,
    peers: [buyerKey, otherKey].map(k => ({ id: publicID(k), origin: 'http://127.0.0.1:9' })) });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  assert.equal(offer.body.details.payment.maxDeposit, 5000);
  const credit = new Map();
  const pay = buyerMeteredPayment({ account: payer, chainId: 84532, token, deposit: 9000, credit });
  const run = (key = buyerKey, p = pay) => requestJob(peer, offer, makeJob(offer, key, 10, { prompt: 'metered' }), undefined, undefined, p);

  // A 5,000-atom deposit (capped to the offer's maxDeposit) pays two 2-credit jobs; the third deposits again.
  for (let i = 0; i < 3; i++) assert.equal(verify((await run()).receipt, 'receipt', seller.id).simulatedCharged, 2);
  assert.deepEqual(journal.all().map(r => [r.atoms, r.state]), [[5000, 'delivered'], [5000, 'delivered']]);
  assert.equal(journal.credit(publicID(buyerKey)), 10000 - 6000);
  assert.equal([...credit.values()][0], 3000);

  // Another buyer key cannot draw that deposit, even with a hand-made credit header.
  const creditHeader = Buffer.from(JSON.stringify({ credit: true })).toString('base64url');
  const stolen = makeJob(offer, otherKey, 10, { prompt: 'free?' });
  const refused = await exchange(seller.origin, JOBS, { method: 'POST', payload: stolen, headers: { 'x-silkbroad-payment': creditHeader } });
  assert.equal(refused.statusCode, 402);
  assert.equal(journal.credit(publicID(buyerKey)), 4000);

  // A deposit above the offer's maxDeposit and a fixed-price exact header are refused.
  const big = buyerMeteredPayment({ account: payer, chainId: 84532, token, deposit: 9000 });
  const job = makeJob(offer, buyerKey, 10, { prompt: 'x' });
  const fat = { ...offer, body: { ...offer.body, details: { ...offer.body.details, payment: { ...details, maxDeposit: 9000 } } } };
  await assert.rejects(hook.authorize({ job, jobId: envelopeID(job), offer, header: await big(fat, job, envelopeID(job)) }), /deposit outside/);
  const exactHeader = await buyerPayment({ account: payer, chainId: 84532, token, maxAtoms: 3000 })(
    { ...offer, body: { ...offer.body, details: { ...offer.body.details, payment: paymentDetails({ ...details, maxDeposit: undefined }) } } }, job, envelopeID(job));
  await assert.rejects(hook.authorize({ job, jobId: envelopeID(job), offer, header: exactHeader }), /deposit outside/);

  // An authorized job that is released, or a crash, gives the held credit back; a charge never exceeds the hold.
  const held = await hook.authorize({ job, jobId: envelopeID(job), offer, header: creditHeader });
  assert.deepEqual(held, { limit: 3, credit: 3000 }); // the newest deposit's remainder; 1,000 atoms are left on the first
  await assert.rejects(hook.delivered({ jobId: envelopeID(job), receiptId: 'r', charged: 4 }), /exceeds/);
  await hook.released({ jobId: envelopeID(job) });
  assert.equal(journal.credit(publicID(buyerKey)), 4000);
  // A failed job drops the buyer's local balance, so the next job deposits rather than guesses.
  const job2 = makeJob(offer, buyerKey, 10, { prompt: 'y' });
  assert.deepEqual(JSON.parse(Buffer.from(await pay(offer, job2, envelopeID(job2)), 'base64url')), { credit: true });
  pay.outcome(envelopeID(job2), false);
  assert.equal(credit.size, 0);
});

test('batched: the seller reports the balance, so a lost credit file strands nothing (#66)', async t => {
  const journal = new PaymentJournal(join(mkdtempSync(join(tmpdir(), 'silkbroad-balance-')), 'seller.sqlite'));
  t.after(() => journal.close());
  const details = paymentDetails({ chainId: 84532, token, name: 'USDC', version: '2', payTo: payee.address, atomsPerCredit: 1000, prepayJobs: 3 });
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, payment: sellerPayment({ details, journal }),
    peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }] });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  const store = new Map();
  const credit = { get: k => store.get(k), set: (k, v) => store.set(k, v), delete: k => store.delete(k) };
  const pay = buyerPayment({ account: payer, chainId: 84532, token, maxAtoms: 3000, batch: 3, credit });
  const run = async () => {
    const job = makeJob(offer, buyerKey, 3, { prompt: 'balance' });
    const response = await exchange(seller.origin, JOBS, { method: 'POST', payload: job, headers: { 'x-silkbroad-payment': await pay(offer, job, envelopeID(job)) } });
    response.destroy();
    return response.headers['x-silkbroad-credit'];
  };
  // requestJob carries the reported balance into the credit store.
  await requestJob(peer, offer, makeJob(offer, buyerKey, 3, { prompt: 'first' }), undefined, undefined, pay);
  assert.deepEqual([...store.values()], [6000]);
  // The buyer loses its credit file: it prepays again, and the seller reports old plus new credit.
  store.clear();
  await requestJob(peer, offer, makeJob(offer, buyerKey, 3, { prompt: 'second' }), undefined, undefined, pay);
  assert.deepEqual([...store.values()], [12000]);
  assert.equal(journal.all().length, 2);
  // Four more jobs draw on that credit with no new authorization.
  for (let i = 0; i < 4; i++) await requestJob(peer, offer, makeJob(offer, buyerKey, 3, { prompt: 'credit ' + i }), undefined, undefined, pay);
  assert.deepEqual([...store.values()], [0]);
  assert.equal(journal.all().length, 2);
  assert.equal(journal.credit(publicID(buyerKey)), 0);
  // The header is on the raw response: a fresh 3-job prepayment reports its 2 jobs left.
  assert.equal(await run(), '6000');
});

// Opt-in full rehearsal on a local chain: SILKBROAD_ANVIL=/path/to/anvil and
// It deploys the committed MockUSDC.bin (solc 0.8.28, optimizer on).
const anvil = process.env.SILKBROAD_ANVIL, bin = fileURLToPath(new URL('./MockUSDC.bin', import.meta.url));
test('local chain: one job, one finalized payment, no double pay', { skip: !anvil && 'set SILKBROAD_ANVIL' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-anvil-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const rpc = 'http://127.0.0.1:' + port;
  const node = spawn(anvil, ['--port', String(port), '--slots-in-an-epoch', '1', '--block-time', '1', '--silent'], { stdio: 'ignore' });
  try {
    const client = createTestClient({ mode: 'anvil', transport: http(rpc) }).extend(publicActions);
    for (let i = 0; ; i++) { try { await client.getChainId(); break; } catch (e) { if (i > 50) throw e; await sleep(100); } }
    const keys = [generatePrivateKey(), generatePrivateKey()];
    const [buyer, seller] = keys.map(privateKeyToAccount);
    keys.forEach((key, i) => writeFileSync(join(dir, i + '.evmkey'), key, { mode: 0o600 }));
    await client.setBalance({ address: seller.address, value: 10n ** 18n });
    const chain = { id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
    const deploy = await createWalletClient({ account: seller, chain, transport: http(rpc) }).sendTransaction({
      data: '0x' + readFileSync(bin, 'utf8').trim().replace(/^0x/, '') +
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [buyer.address, 5000n]).slice(2) });
    const { contractAddress } = await client.waitForTransactionReceipt({ hash: deploy });
    const script = fileURLToPath(new URL('./pay.mjs', import.meta.url));
    const run = () => promisify(execFile)(process.execPath, [script, '--rpc', rpc, '--chain', '31337', '--token', contractAddress,
      '--buyer-wallet', join(dir, '0.evmkey'), '--seller-wallet', join(dir, '1.evmkey'), '--journal', join(dir, 'j.sqlite'),
      '--finality-timeout', '60'], { timeout: 90_000 }).then(r => r.stdout, e => e.stdout);
    const balance = a => client.readContract({ address: contractAddress, functionName: 'balanceOf', args: [a],
      abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }] });
    const first = (await run()).trim().split('\n').map(JSON.parse);
    assert.equal(first.at(-1).step, 'PASS', JSON.stringify(first.at(-1)));
    assert.equal(first.at(-1).atoms, 3000);
    assert.deepEqual([await balance(buyer.address), await balance(seller.address)], [2000n, 3000n]);
    // Second run: buyer now holds less than one job's price, so nothing is signed or sent.
    const second = (await run()).trim().split('\n').map(JSON.parse);
    assert.equal(second.at(-1).step, 'FAIL');
    assert.match(second.at(-1).error, /buyer needs test USDC/);
    assert.deepEqual([await balance(buyer.address), await balance(seller.address)], [2000n, 3000n]);
  } finally { node.kill('SIGKILL'); }
});

test('serve --pay and buy --pay: separate processes trade one paid job, journaled before it runs', async () => {
  const { cli, eventually, withNodes } = await import('../../support/local-demo.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-paycli-'));
  const [buyerWallet, sellerWallet] = ['buyer', 'seller'].map(name => {
    const file = join(dir, name + '.evmkey');
    writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
    return file;
  });
  const testToken = '0x4ed1ff679e295d36af42a40087878bce203062ac';
  const journalFile = join(dir, 'seller.sqlite');
  const pay = ['--pay', 'base-sepolia', '--pay-token', testToken];
  await withNodes(async n => {
    const payTo = JSON.parse(n.sellerOutput().split('\n')[0]).payTo;
    assert.equal(payTo, privateKeyToAccount(readFileSync(sellerWallet, 'utf8').trim()).address);
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const buy = (...extra) => cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
      '--cap', '3', '--prompt', 'paid over the wire', ...extra);
    // Unpaid buy of a paid offer and a ceiling below the price are both refused before any work.
    await assert.rejects(buy(), /offer requires payment/);
    await assert.rejects(buy(...pay, '--pay-wallet', buyerWallet, '--pay-max', '2999'), /ceiling/);
    const lines = (await buy(...pay, '--pay-wallet', buyerWallet, '--pay-max', '3000')).split('\n').map(JSON.parse);
    const receipt = lines.pop();
    assert.equal(verify(receipt, 'receipt', n.sellerID).settlement, 'exact-eip3009');
    const journal = new PaymentJournal(journalFile);
    try {
      const [row] = journal.all();
      assert.deepEqual([row.state, row.receipt_id, row.atoms, row.payee, journal.all().length],
        ['delivered', envelopeID(receipt), 3000, payTo, 1]);
    } finally { journal.close(); }
  }, { sellerArgs: [...pay, '--pay-wallet', sellerWallet, '--pay-journal', journalFile] });
});

test('serve --per --pay and buy --pay-deposit: two one-shot metered buys on one deposit (#104)', async () => {
  const { cli, eventually, withNodes } = await import('../../support/local-demo.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-paydeposit-'));
  const [buyerWallet, sellerWallet] = ['buyer', 'seller'].map(name => {
    const file = join(dir, name + '.evmkey');
    writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
    return file;
  });
  const journalFile = join(dir, 'seller.sqlite'), creditFile = join(dir, 'credit.json');
  const pay = ['--pay', 'base-sepolia', '--pay-token', '0x4ed1ff679e295d36af42a40087878bce203062ac'];
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const buy = () => cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer, '--cap', '3',
      '--prompt', 'metered over the wire', ...pay, '--pay-wallet', buyerWallet, '--pay-deposit', '9000', '--pay-credit', creditFile);
    for (let i = 0; i < 2; i++) assert.equal(verify((await buy()).split('\n').map(JSON.parse).pop(), 'receipt', n.sellerID).simulatedCharged, 3);
    const journal = new PaymentJournal(journalFile);
    try {
      assert.deepEqual(journal.all().map(r => [r.atoms, r.state]), [[7000, 'delivered']]);
      assert.equal(journal.credit(n.buyerID.trim()), 1000);
    } finally { journal.close(); }
    assert.deepEqual(Object.values(JSON.parse(readFileSync(creditFile, 'utf8'))), [1000]);
  }, { sellerArgs: [...pay, '--pay-wallet', sellerWallet, '--pay-journal', journalFile, '--per', 'job', '--pay-deposit-max', '7000'] });
});

test('serve --per period --pay: a subscription is paid once by deposit, pass jobs pay nothing (#105)', async () => {
  const { cli, eventually, withNodes } = await import('../../support/local-demo.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-paysub-'));
  const [buyerWallet, sellerWallet] = ['buyer', 'seller'].map(name => {
    const file = join(dir, name + '.evmkey');
    writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
    return file;
  });
  const journalFile = join(dir, 'seller.sqlite'), passFile = join(dir, 'pass.json');
  const pay = ['--pay', 'base-sepolia', '--pay-token', '0x4ed1ff679e295d36af42a40087878bce203062ac', '--pay-wallet', buyerWallet];
  const connector = fileURLToPath(new URL('../../examples/connectors/word-count.mjs', import.meta.url));
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const buy = (...extra) => cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
      '--service', 'text/word-count-v1', '--input', '{"text":"paid pass"}', ...extra).then(out => out.trim().split('\n').map(JSON.parse));
    // A subscription is metered (per period): --pay-max is refused with a hint before anything is signed.
    await assert.rejects(buy('--cap', '5', '--subscribe', '--pass-out', passFile, ...pay, '--pay-max', '5000'),
      /metered \(per period\): pay it with --pay-deposit ATOMS/);
    const paid = await buy('--cap', '5', '--subscribe', '--pass-out', passFile, ...pay, '--pay-deposit', '5000');
    assert.ok(paid.some(line => line.status === 'pass-saved'), 'pass saved');
    assert.equal(verify(paid.at(-1), 'receipt', n.sellerID).simulatedCharged, 5);
    // Jobs on the pass carry no payment at all and are billed nothing.
    for (let i = 0; i < 2; i++) assert.equal(verify((await buy('--cap', '0', '--pass', passFile)).at(-1), 'receipt', n.sellerID).simulatedCharged, 0);
    const journal = new PaymentJournal(journalFile);
    try {
      assert.deepEqual(journal.all().map(r => [r.atoms, r.state]), [[5000, 'delivered']]);
      assert.equal(journal.credit(n.buyerID.trim()), 0);
    } finally { journal.close(); }
  }, { sellerOffer: '5', sellerArgs: ['--pay', 'base-sepolia', '--pay-token', '0x4ed1ff679e295d36af42a40087878bce203062ac',
    '--pay-wallet', sellerWallet, '--pay-journal', journalFile, '--per', 'period', '--period', '600', '--connector', connector] });
});

test('serve --pay-batch and buy --pay-batch: three one-shot buys, one prepaid authorization (#66)', async () => {
  const { cli, eventually, withNodes } = await import('../../support/local-demo.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-paybatch-'));
  const [buyerWallet, sellerWallet] = ['buyer', 'seller'].map(name => {
    const file = join(dir, name + '.evmkey');
    writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
    return file;
  });
  const journalFile = join(dir, 'seller.sqlite'), creditFile = join(dir, 'credit.json');
  const pay = ['--pay', 'base-sepolia', '--pay-token', '0x4ed1ff679e295d36af42a40087878bce203062ac'];
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const buy = (...extra) => cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
      '--cap', '3', '--prompt', 'batched over the wire', ...pay, '--pay-wallet', buyerWallet, '--pay-max', '3000', ...extra);
    await assert.rejects(buy('--pay-batch', '3'), /go together/);
    for (let i = 0; i < 3; i++) {
      const receipt = (await buy('--pay-batch', '3', '--pay-credit', creditFile)).split('\n').map(JSON.parse).pop();
      assert.equal(verify(receipt, 'receipt', n.sellerID).settlement, 'exact-eip3009');
    }
    const journal = new PaymentJournal(journalFile);
    try {
      assert.deepEqual(journal.all().map(r => [r.atoms, r.state]), [[9000, 'delivered']]);
      assert.equal(journal.credit(n.buyerID), 0);
      assert.deepEqual(Object.values(JSON.parse(readFileSync(creditFile, 'utf8'))), [0]);
    } finally { journal.close(); }
    // A deleted credit file: the next buy prepays again and the seller's reported balance refills the file.
    rmSync(creditFile);
    await buy('--pay-batch', '3', '--pay-credit', creditFile);
    assert.deepEqual(Object.values(JSON.parse(readFileSync(creditFile, 'utf8'))), [6000]);
  }, { sellerArgs: [...pay, '--pay-wallet', sellerWallet, '--pay-journal', journalFile, '--pay-batch', '3'] });
});

test('mcp --pay-batch: MCP buys in two processes share one prepaid authorization (#66)', async () => {
  const { cli, eventually, withNodes } = await import('../../support/local-demo.mjs');
  const { withMcp } = await import('../../support/mcp.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-agentbatch-'));
  const [buyerWallet, sellerWallet] = ['buyer', 'seller'].map(name => {
    const file = join(dir, name + '.evmkey');
    writeFileSync(file, generatePrivateKey() + '\n', { mode: 0o600 });
    return file;
  });
  const journalFile = join(dir, 'seller.sqlite'), creditFile = join(dir, 'credit.json');
  const pay = ['--pay', 'base-sepolia', '--pay-token', '0x4ed1ff679e295d36af42a40087878bce203062ac'];
  const buyerPay = [...pay, '--pay-wallet', buyerWallet, '--pay-max', '3000', '--pay-batch', '4', '--pay-credit', creditFile];
  const rows = () => { const j = new PaymentJournal(journalFile); try { return j.all().map(r => [r.atoms, r.state]); } finally { j.close(); } };
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
    const buy = async (rpc, prompt) => (await rpc('tools/call', { name: 'buy_inference', arguments: { prompt } })).result;
    // Without --pay MCP cannot buy a paid offer; nothing is authorized.
    await withMcp(n, 3, async ({ rpc }) => {
      const refused = await buy(rpc, 'unpaid');
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /offer requires payment/);
    });
    assert.deepEqual(rows(), []);
    await withMcp(n, 3, async ({ rpc }) => {
      for (const prompt of ['first paid', 'second paid']) {
        const bought = await buy(rpc, prompt);
        assert.equal(bought.isError, false, JSON.stringify(bought));
        assert.equal(bought.structuredContent.settlement, 'exact-eip3009');
      }
    }, buyerPay);
    await withMcp(n, 3, async ({ rpc }) => {
      const bought = (await rpc('tools/call', { name: 'buy_inference', arguments: { prompt: 'paid via mcp' } })).result;
      assert.equal(bought.isError, false, JSON.stringify(bought));
      assert.equal(bought.structuredContent.output, 'mock: paid via mcp');
      assert.equal(bought.structuredContent.settlement, 'exact-eip3009');
    }, buyerPay);
    // Three jobs over two processes drew on one authorization for four; one job of credit is left.
    assert.deepEqual(rows(), [[12000, 'delivered']]);
    assert.deepEqual(Object.values(JSON.parse(readFileSync(creditFile, 'utf8'))), [3000]);
  }, { sellerArgs: [...pay, '--pay-wallet', sellerWallet, '--pay-journal', journalFile, '--pay-batch', '4'] });
});

test('buy --review-with --pay: the reviewer is paid as its own job, to its own wallet', async () => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-payreview-'));
  const children = [];
  try {
    const pay = ['--pay', 'base-sepolia', '--pay-token', '0x4ed1ff679e295d36af42a40087878bce203062ac'];
    const [buyer, seller, reviewer] = await Promise.all((await ports(3)).map(async (bind, i) => {
      const name = ['buyer', 'seller', 'reviewer'][i], key = join(dir, name), wallet = join(dir, name + '.evmkey');
      writeFileSync(wallet, generatePrivateKey() + '\n', { mode: 0o600 });
      const id = await cli('keygen', '--out', key);
      return { bind, key, wallet, id, origin: 'http://' + bind, peer: id + '@http://' + bind, journal: join(dir, name + '.sqlite') };
    }));
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    const paid = role => [...pay, '--pay-wallet', role.wallet, '--pay-journal', role.journal];
    await Promise.all([
      serve(seller, '--offer', '3', '--peer=' + buyer.peer, ...paid(seller)),
      serve(reviewer, '--review-service', '--offer', '2', '--peer=' + buyer.peer, ...paid(reviewer)),
      serve(buyer, '--peer=' + seller.peer, '--peer=' + reviewer.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 2, 'buyer view');
    const lines = (await cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      '--prompt', 'paid and reviewed', '--review-with=' + reviewer.peer, '--review-cap', '2',
      ...pay, '--pay-wallet', buyer.wallet, '--pay-max', '3000')).split('\n').map(line => JSON.parse(line));
    const attestation = lines.pop(), reviewReceipt = lines.pop(), receipt = lines.pop();
    assert.equal(attestation.kind, 'attestation');
    assert.equal(verify(receipt, 'receipt', seller.id).settlement, 'exact-eip3009');
    assert.equal(verify(reviewReceipt, 'receipt', reviewer.id).settlement, 'exact-eip3009');
    const rows = role => { const j = new PaymentJournal(role.journal); try { return j.all(); } finally { j.close(); } };
    const address = role => privateKeyToAccount(readFileSync(role.wallet, 'utf8').trim()).address;
    const [sold] = rows(seller), [reviewed] = rows(reviewer);
    assert.deepEqual([sold.receipt_id, sold.atoms, sold.payee], [envelopeID(receipt), 3000, address(seller)]);
    assert.deepEqual([reviewed.receipt_id, reviewed.atoms, reviewed.payee, rows(reviewer).length],
      [envelopeID(reviewReceipt), 2000, address(reviewer), 1]);
  } finally { await stopNodes(children); }
});

test('buy --escrow-reviewer: the job is paid into the review escrow and the reviewer signs its verdict (#48)', async () => {
  const { cli, eventually, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-escrowbuy-'));
  const children = [];
  try {
    const pay = ['--pay', 'base-sepolia', '--pay-token', '0x7c2c473fe8587491e8c1acb74c30bb9ed022e620'];
    const [buyer, seller, reviewer, mute] = await Promise.all((await ports(4)).map(async (bind, i) => {
      const name = ['buyer', 'seller', 'reviewer', 'mute'][i], key = join(dir, name), wallet = join(dir, name + '.evmkey');
      writeFileSync(wallet, generatePrivateKey() + '\n', { mode: 0o600 });
      const id = await cli('keygen', '--out', key);
      return { bind, key, wallet, id, origin: 'http://' + bind, peer: id + '@http://' + bind, journal: join(dir, name + '.sqlite') };
    }));
    const address = role => privateKeyToAccount(readFileSync(role.wallet, 'utf8').trim()).address;
    const contract = privateKeyToAccount(generatePrivateKey()).address;
    const serve = (role, ...args) => start(children, '--bind', role.bind, '--key', role.key, ...args);
    const paid = role => [...pay, '--pay-wallet', role.wallet, '--pay-journal', role.journal];
    await Promise.all([
      serve(seller, '--offer', '3', '--peer=' + buyer.peer, ...paid(seller), '--escrow', contract, '--escrow-reviewer', address(reviewer),
        '--escrow-reviewer', address(mute)),
      serve(reviewer, '--review-service', '--offer', '2', '--peer=' + buyer.peer, ...paid(reviewer), '--verdict-key', reviewer.wallet),
      // #212: a listed reviewer that signs no verdicts, so the review never comes back.
      serve(mute, '--review-service', '--offer', '2', '--peer=' + buyer.peer, ...paid(mute)),
      serve(buyer, '--peer=' + seller.peer, '--peer=' + reviewer.peer, '--peer=' + mute.peer),
    ]);
    await eventually(async () => JSON.parse(await cli('list', '--node', buyer.origin)).length === 3, 'buyer view');
    const buy = (...extra) => cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      '--prompt', 'escrowed and reviewed', '--review-with=' + reviewer.peer, '--review-cap', '2', '--no-peer-transport',
      ...pay, '--pay-wallet', buyer.wallet, '--pay-max', '3000', ...extra);
    await assert.rejects(buy('--escrow-reviewer', address(buyer)), /does not accept this reviewer/);
    await assert.rejects(cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4', '--prompt', 'x',
      ...pay, '--pay-wallet', buyer.wallet, '--pay-max', '3000', '--escrow-reviewer', address(reviewer)), /needs --pay with --pay-max and --review-with/);
    const verdictFile = join(dir, 'verdict.json');
    const lines = (await buy('--escrow-reviewer', address(reviewer), '--escrow-seconds', '3600', '--verdict-out', verdictFile))
      .split('\n').map(line => JSON.parse(line));
    const status = lines.pop(), attestation = lines.pop(), reviewReceipt = lines.pop(), receipt = lines.pop();
    assert.equal(attestation.kind, 'attestation');
    assert.equal(verify(reviewReceipt, 'receipt', reviewer.id).settlement, 'exact-eip3009');
    // The mock seller's output is not a JSON object, so the demo method fails it: a refund verdict.
    const saved = JSON.parse(readFileSync(verdictFile, 'utf8'));
    assert.deepEqual([status.status, status.escrowId, status.pass, status.contract], ['escrow-verdict', saved.escrowId, false, contract]);
    const rows = role => { const j = new PaymentJournal(role.journal); try { return j.all(); } finally { j.close(); } };
    const [sold] = rows(seller), [reviewed] = rows(reviewer);
    // The seller journaled the escrow payment under the same escrow id; the reviewer was paid plainly, to itself.
    assert.deepEqual([sold.receipt_id, sold.atoms, sold.nonce], [envelopeID(receipt), 3000, saved.escrowId]);
    assert.deepEqual([reviewed.receipt_id, reviewed.payee], [envelopeID(reviewReceipt), address(reviewer)]);
    assert.equal(await recoverTypedDataAddress({ ...typedVerdict({ chainId: 84532, contract, escrowId: saved.escrowId, pass: false }),
      signature: saved.verdict }), address(reviewer));

    // MCP takes the same flags: buy_inference pays into the escrow and returns the verdict escrow-settle reads.
    const { withMcp } = await import('../../support/mcp.mjs');
    const mcpArgs = ['--review-with=' + reviewer.peer, '--review-cap', '2', '--no-peer-transport', ...pay, '--pay-wallet', buyer.wallet,
      '--pay-max', '3000', '--escrow-reviewer', address(reviewer), '--escrow-seconds', '3600'];
    await assert.rejects(cli('mcp', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      ...pay, '--pay-wallet', buyer.wallet, '--pay-max', '3000', '--escrow-reviewer', address(reviewer)), /needs --pay with --pay-max and --review-with/);
    const n = { buyerOrigin: buyer.origin, buyerKey: buyer.key, sellerPeer: seller.peer };
    const bought = await withMcp(n, 4, async ({ rpc }) => (await Promise.all(['first', 'second'].map(prompt =>
      rpc('tools/call', { name: 'buy_inference', arguments: { prompt } })))).map(reply => reply.result), mcpArgs);
    const ids = bought.map(result => {
      assert.equal(result.isError, false, JSON.stringify(result));
      const { escrow_verdict: verdict, review } = result.structuredContent;
      assert.deepEqual([verdict.pass, verdict.contract, verdict.chainId, review.passes], [false, contract, 84532, false]);
      assert.deepEqual(readVerdict(JSON.stringify(verdict)).escrowId, verdict.escrowId);
      return verdict.escrowId;
    });
    // Two concurrent calls, two escrows: each verdict settles its own job's escrow, as journaled by the seller.
    assert.deepEqual(rows(seller).slice(1).map(row => row.nonce).sort(), [...ids].sort());
    assert.notEqual(ids[0], ids[1]);

    // #212: the job is in the escrow but the review never comes back: buy fails, leaving a refund ticket that
    // escrow-settle takes only with --refund-expired.
    const ticketFile = join(dir, 'ticket.json');
    const failed = await cli('buy', '--key', buyer.key, '--node', buyer.origin, '--peer=' + seller.peer, '--cap', '4',
      '--prompt', 'escrowed, never reviewed', '--review-with=' + mute.peer, '--review-cap', '2', '--no-peer-transport',
      ...pay, '--pay-wallet', buyer.wallet, '--pay-max', '3000', '--escrow-reviewer', address(mute), '--verdict-out', ticketFile)
      .then(() => assert.fail('buy should fail'), error => error);
    assert.match(String(failed.message ?? failed), /job rejected \(HTTP 400\): invalid_service_input/);
    assert.equal(JSON.parse(failed.stdout.trim().split('\n').pop()).status, 'escrow-unreviewed');
    const ticket = JSON.parse(readFileSync(ticketFile, 'utf8'));
    assert.deepEqual(Object.keys(ticket).sort(), ['chainId', 'contract', 'deadline', 'escrowId']);
    assert.deepEqual([ticket.chainId, ticket.contract], [84532, contract]);
    assert.equal(rows(seller).at(-1).nonce, ticket.escrowId);
    assert.throws(() => readVerdict(JSON.stringify(ticket)), /refund ticket/);
    assert.deepEqual(readVerdict(JSON.stringify(ticket), { refund: true }).escrowId, ticket.escrowId);
    await assert.rejects(cli('escrow-settle', '--verdict', ticketFile, '--pay-wallet', buyer.wallet, '--pay-rpc', 'http://127.0.0.1:9'),
      /refund ticket/);

    // #214: MCP returns the same refund ticket next to the review error.
    const muteArgs = mcpArgs.map(a => a === '--review-with=' + reviewer.peer ? '--review-with=' + mute.peer : a === address(reviewer) ? address(mute) : a);
    const mcpRefund = await withMcp(n, 4, async ({ rpc }) =>
      (await rpc('tools/call', { name: 'buy_inference', arguments: { prompt: 'mcp, never reviewed' } })).result, muteArgs);
    assert.equal(mcpRefund.isError, false, JSON.stringify(mcpRefund));
    const { escrow_refund: mcpTicket, escrow_verdict: noVerdict, review: mcpReview } = mcpRefund.structuredContent;
    assert.equal(noVerdict, undefined);
    assert.match(mcpReview.error, /invalid_service_input/);
    assert.deepEqual([mcpTicket.chainId, mcpTicket.contract, rows(seller).at(-1).nonce], [84532, contract, mcpTicket.escrowId]);
    assert.equal(readVerdict(JSON.stringify(mcpTicket), { refund: true }).escrowId, mcpTicket.escrowId);
  } finally { await stopNodes(children); }
});

// In-memory stand-in for an EIP-3009 token on a chain whose finalized head we move by hand.
// latencyMs delays every call like a remote RPC; calls counts them.
function fakeChain({ chainId, token, latencyMs = 0 }) {
  const used = new Set(), txs = new Map(), blocks = [], nonces = new Set();
  let head = 0n, finalized = 0n, writes = 0, revert = false, calls = 0;
  const opened = [];
  // ReviewEscrow.open(terms, authorization) moves the buyer's authorization into the escrow contract.
  // A plain transfer(to, value) (a refund, #280) moves the sender's own tokens: no authorization nonce.
  const transfer = ({ functionName, address, args, account }) => functionName === 'open'
    ? [args[0].buyer, address, args[0].value, 0n, args[1].validBefore, escrowIdOf(args[0])]
    : functionName === 'transfer' ? [account.address, args[0], args[1], 0n, 0n, 'transfer:' + head] : args;
  const hashOf = n => '0x' + n.toString(16).padStart(64, '0');
  const methods = {
    getTransactionCount: async () => writes,
    getChainId: async () => chainId,
    readContract: async ({ functionName, args }) => {
      assert.equal(functionName, 'authorizationState');
      return used.has(args[0] + args[1]);
    },
    simulateContract: async call => { const [from, , , , , nonce] = transfer(call); if (used.has(from + nonce)) throw new Error('authorization is used'); },
    writeContract: async call => {
      const txNonce = call.nonce;
      if (txNonce !== undefined) { assert.ok(!nonces.has(txNonce), 'nonce reused'); nonces.add(txNonce); }
      writes++;
      opened.push(call.functionName === 'open' ? call : undefined);
      const [from, to, value, , , nonce] = transfer(call);
      used.add(from + nonce);
      head += 1n;
      const hash = hashOf(1000n + head);
      blocks[Number(head)] = hashOf(head);
      txs.set(hash, { status: revert ? 'reverted' : 'success', blockNumber: head, blockHash: hashOf(head), logs: [{
        address: token, topics: encodeEventTopics({ abi: TOKEN_ABI, eventName: 'Transfer', args: { from, to } }),
        data: encodeAbiParameters([{ type: 'uint256' }], [value]), blockNumber: head, logIndex: 0, transactionIndex: 0,
        transactionHash: hash, blockHash: hashOf(head), removed: false }] });
      return hash;
    },
    getTransactionReceipt: async ({ hash }) => { const tx = txs.get(hash); if (!tx) throw new Error('not found'); return tx; },
    getBlock: async ({ blockTag, blockNumber }) => blockTag === 'finalized'
      ? { number: finalized } : { number: blockNumber, hash: blocks[Number(blockNumber)] },
  };
  const client = Object.fromEntries(Object.entries(methods).map(([name, fn]) => [name, async (...args) => {
    calls++;
    if (latencyMs) await sleep(latencyMs);
    return fn(...args);
  }]));
  return { client, opened, calls: () => calls, finalizeAll: () => { finalized = head; }, writes: () => writes, revertNext: () => { revert = true; } };
}

test('resale without float: the buyer\'s payment lands before the job runs, a failed job is refunded', async t => {
  const journal = new PaymentJournal(join(mkdtempSync(join(tmpdir(), 'silkbroad-early-')), 'seller.sqlite'));
  t.after(() => journal.close());
  const chain = fakeChain({ chainId: 84532, token });
  const events = [];
  const log = (step, data) => events.push({ step, ...data });
  const settle = settler({ journal, account: payee, chainId: 84532, token, pub: chain.client, wallet: chain.client, log });
  const details = paymentDetails({ chainId: 84532, token, name: 'USDC', version: '2', payTo: payee.address, atomsPerCredit: 1000 });
  let fail = false, writesSeen;
  const connector = { service: 'text/echo-v1', validate() {}, async *run(input) {
    writesSeen = chain.writes(); // what an upstream call would see: has the buyer already paid us?
    if (fail) throw new Error('upstream down');
    yield JSON.stringify(input);
  } };
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, adapter: toAdapter(connector),
    payment: settledFirst(sellerPayment({ details, journal }), settle, log), peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }] });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  const pay = buyerPayment({ account: payer, chainId: 84532, token, maxAtoms: 3000 });

  const job = makeJob(offer, buyerKey, 3, { text: 'hi' });
  await requestJob(peer, offer, job, undefined, undefined, pay);
  assert.equal(writesSeen, 1, 'the buyer paid on chain before the job ran');
  const row = journal.get(envelopeID(job));
  assert.equal(row.state, 'submitted');
  await settle.tick();
  assert.equal(chain.writes(), 1, 'the settler does not send it again');
  chain.finalizeAll();
  await settle.tick();
  assert.equal(journal.get(envelopeID(job)).state, 'finalized');

  fail = true;
  const bad = makeJob(offer, buyerKey, 3, { text: 'boom' });
  await assert.rejects(requestJob(peer, offer, bad, undefined, undefined, pay));
  for (let i = 0; i < 50 && !events.some(e => e.step === 'payment-refunded'); i++) await sleep(10);
  const refund = events.find(e => e.step === 'payment-refunded');
  assert.deepEqual([refund.jobId, refund.to, refund.atoms], [envelopeID(bad), payer.address, 3000]);
  assert.equal(chain.writes(), 3, 'one payment in, one refund out');
  assert.equal(journal.get(envelopeID(bad)).state, 'signed', 'a refunded job is never settled again');
  await settle.tick();
  assert.equal(chain.writes(), 3);
  assert.equal(await settle.refund(envelopeID(bad)), undefined, 'refunds once');

});

test('seller settles delivered jobs on chain, resumes after restart, never pays twice', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'silkbroad-settle-')), 'seller.sqlite');
  const chain = fakeChain({ chainId: 84532, token });
  const events = [];
  const make = journal => settler({ journal, account: payee, chainId: 84532, token, pub: chain.client,
    others: [chain.client], wallet: chain.client, log: (step, data) => events.push({ step, ...data }) });
  const sign = async (id, journal) => {
    const t = { ...terms, jobId: id };
    journal.sign({ jobId: id, chainId: 84532, token, payer: payer.address, payee: payee.address, atoms: 3000,
      validBefore: t.validBefore, signature: await payer.signTypedData(typedAuthorization(t)) });
  };
  let journal = new PaymentJournal(file);
  await sign(jobId, journal);
  await sign('cd'.repeat(32), journal); // dispatched but never delivered: must never be charged
  await make(journal).tick();
  assert.equal(chain.writes(), 0);
  journal.advance(jobId, 'delivered', { receipt_id: 'ef'.repeat(32) });

  await make(journal).tick();
  assert.equal(journal.get(jobId).state, 'submitted');
  assert.equal(chain.writes(), 1);
  // Crash before finality: a fresh process with the same journal waits, then finalizes without resubmitting.
  journal.close();
  journal = new PaymentJournal(file);
  const restarted = make(journal);
  await restarted.tick();
  assert.equal(journal.get(jobId).state, 'submitted');
  chain.finalizeAll();
  await restarted.tick();
  assert.equal(journal.get(jobId).state, 'finalized');
  assert.equal(chain.writes(), 1);
  assert.equal(journal.get('cd'.repeat(32)).state, 'signed');
  assert.deepEqual(events.map(e => e.step), ['payment-submitted', 'payment-finalized']);

  // A delivered row whose authorization is already spent on chain is reported, not re-sent.
  const other = 'ee'.repeat(32);
  await sign(other, journal);
  journal.advance(other, 'delivered', { receipt_id: 'dd'.repeat(32) });
  const row = journal.get(other);
  await chain.client.writeContract({ args: [row.payer, row.payee, 3000n, 0n, 0n, row.nonce] });
  await restarted.tick();
  assert.equal(journal.get(other).state, 'delivered');
  assert.match(events.at(-1).error, /already used on chain/);
  assert.equal(chain.writes(), 2);

  // A reverted transaction is reported and never marked finalized.
  const third = 'ff'.repeat(32);
  await sign(third, journal);
  journal.advance(third, 'delivered', { receipt_id: 'cc'.repeat(32) });
  chain.revertNext();
  await restarted.tick();
  chain.finalizeAll();
  const before = events.length;
  await restarted.tick();
  assert.equal(journal.get(third).state, 'submitted');
  assert.ok(events.slice(before).some(e => /reverted/.test(e.error)));
  journal.close();
});

test('settler keeps up with 500 paid jobs over a 150 ms RPC', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'silkbroad-settle-load-')), 'seller.sqlite');
  const chain = fakeChain({ chainId: 84532, token, latencyMs: 150 });
  const journal = new PaymentJournal(file);
  const ids = Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(64, '0'));
  for (const id of ids) {
    const t = { ...terms, jobId: id };
    journal.sign({ jobId: id, chainId: 84532, token, payer: payer.address, payee: payee.address, atoms: 3000,
      validBefore: t.validBefore, signature: await payer.signTypedData(typedAuthorization(t)) });
    journal.advance(id, 'delivered', { receipt_id: id.replace(/^0/, 'f') });
  }
  const errors = [];
  const s = settler({ journal, account: payee, chainId: 84532, token, pub: chain.client, others: [chain.client],
    wallet: chain.client, log: (step, data) => { if (step === 'payment-error') errors.push(data.error); } });
  const timed = async () => { const t = performance.now(); await s.tick(); return (performance.now() - t) / 1000; };
  const submitSeconds = await timed();
  assert.deepEqual(errors, []);
  assert.equal(chain.writes(), 500);
  assert.ok(submitSeconds < 10, 'submit tick took ' + submitSeconds + ' s');
  await s.tick(); // first look at each receipt
  const calls = chain.calls();
  const waitSeconds = await timed();
  assert.ok(waitSeconds < 1, 'waiting tick took ' + waitSeconds + ' s');
  assert.equal(chain.calls() - calls, 2, 'a waiting tick reads only the finalized head of each RPC');
  chain.finalizeAll();
  await s.tick();
  assert.equal(journal.pending().length, 0);
  assert.equal(chain.writes(), 500);
  journal.close();
});

test('Base mainnet (#280): real USDC only with --pay-mainnet, never for escrows, domain checked on chain', async t => {
  const usdc = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  assert.throws(() => resolve('base', usdc), /add --pay-mainnet/);
  assert.deepEqual(resolve('base', usdc.toLowerCase(), true), { chainId: 8453, token: usdc, mainnet: true, name: 'USD Coin', version: '2' });
  assert.throws(() => resolve('base', token, true), /tokens allowed on base/); // Sepolia USDC is not a mainnet token
  assert.throws(() => resolve('base-sepolia', '0x4ed1ff679e295d36af42a40087878bce203062ac', true), /only for a mainnet/);
  assert.throws(() => resolve('toString', usdc), /--pay supports only/);
  assert.equal(resolve('base-sepolia', '0x4ed1ff679e295d36af42a40087878bce203062ac').mainnet, false);

  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-mainnet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const walletFile = join(dir, 'w.evmkey'), journalFile = join(dir, 'j.sqlite');
  writeFileSync(walletFile, generatePrivateKey() + '\n', { mode: 0o600 });
  const base = { network: 'base', token: usdc, walletFile, mainnet: true };
  assert.throws(() => buyEscrowPayment({ ...base, maxAtoms: 2000, reviewer: payee.address, seconds: 60 }), /only on test networks/);
  assert.throws(() => servePayment({ ...base, journalFile, escrow: { contract: payee.address, reviewers: [payee.address], maxSeconds: 60 } }),
    /only on test networks/);
  assert.ok(buyPayment({ ...base, maxAtoms: 2000 }));
  // Resale settles before the job (#280): it needs a settler (--pay-rpc) and one plain payment per job.
  assert.throws(() => servePayment({ ...base, journalFile, settleFirst: true }), /needs --pay-rpc/);
  assert.throws(() => servePayment({ ...base, journalFile, rpc: 'http://127.0.0.1:9', settleFirst: true, prepayJobs: 5 }), /no --per, --pay-batch/);
  const served = servePayment({ ...base, journalFile });
  assert.equal(served.settle, undefined);
  served.journal.close();
  await assert.rejects(verdictSigner({ walletFile }).sign({ escrow: { chainId: 8453, contract: payee.address, token: usdc,
    buyer: payer.address, seller: payee.address, value: 1, deadline: 1 }, jobId, pass: true }), /only on test networks/);

  // The seller reads the token's EIP-712 domain before submitting anything; a mismatch stops settlement.
  const pubWith = (name, version) => ({ getChainId: async () => 8453,
    readContract: async ({ functionName }) => ({ name, version })[functionName] });
  const journal = new PaymentJournal(join(dir, 's.sqlite'));
  t.after(() => journal.close());
  const make = pub => settler({ journal, account: payee, chainId: 8453, token: usdc, pub, wallet: pub, domain: { name: 'USD Coin', version: '2' } });
  await assert.rejects(make(pubWith('USDC', '2')).tick(), /domain on chain is USDC\/2/);
  await make(pubWith('USD Coin', '2')).tick();
});

test('serve refuses --pay-rpc without --pay', async () => {
  const { cli } = await import('../../support/local-demo.mjs');
  const key = join(mkdtempSync(join(tmpdir(), 'silkbroad-payrpc-')), 'k');
  await cli('keygen', '--out', key).catch(() => {});
  await assert.rejects(cli('serve', '--key', key, '--offer', '3', '--pay-rpc', 'http://127.0.0.1:9'), /--pay-rpc needs --pay/);
});

test('fund.mjs caps top-ups and signs a token authorization the holder can be recovered from', async () => {
  const { authorizationFor, fundingPlan } = await import('./fund.mjs');
  const { recoverTypedDataAddress } = await import('viem');
  const holder = privateKeyToAccount(generatePrivateKey()), to = privateKeyToAccount(generatePrivateKey()).address;
  assert.equal(fundingPlan({ seller: to, buyer: to, wei: '500000000000000', atoms: '5000' }).atoms, 5000n);
  assert.throws(() => fundingPlan({ seller: to, buyer: to, wei: '1', atoms: '100001' }), /--atoms/);
  assert.throws(() => fundingPlan({ seller: to, buyer: to, wei: '0', atoms: '1' }), /--wei/);
  const typed = authorizationFor({ from: holder.address, to, atoms: 5000n, now: 1000, nonce: '0x' + '11'.repeat(32) });
  assert.equal(await recoverTypedDataAddress({ ...typed, signature: await holder.signTypedData(typed) }), holder.address);
  assert.equal(typed.message.validBefore, 4600n);
});

test('live-batch.mjs without --rpc: N buys delivered on one prepaid authorization (#66)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-livebatch-'));
  for (const name of ['buyer', 'seller']) writeFileSync(join(dir, name + '.evmkey'), generatePrivateKey() + '\n', { mode: 0o600 });
  const journalFile = join(dir, 'journal.sqlite');
  const script = fileURLToPath(new URL('./live-batch.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, '--wallets', dir, '--journal', journalFile, '--jobs', '2'],
    { timeout: 60_000 });
  const lines = stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.filter(l => 'job' in l).map(l => [l.settlement, l.creditLeft]), [['exact-eip3009', 3000], ['exact-eip3009', 0]]);
  assert.deepEqual(lines.at(-1).payments.map(p => [p.atoms, p.state]), [[6000, 'delivered']]);
  rmSync(dir, { recursive: true, force: true });
});

test('review escrow: offer terms match spec vector 21 and the seller takes only listed reviewers and deadlines (#48)', async t => {
  const vector = JSON.parse(readFileSync(new URL('../../test/spec-vectors/valid/21-listing-offer-escrow.json', import.meta.url), 'utf8'));
  const d = vector.body.details.payment;
  assert.deepEqual(paymentDetails(d), d);
  for (const escrow of [{ ...d.escrow, reviewers: [] }, { ...d.escrow, maxSeconds: 599 }, { ...d.escrow, maxSeconds: 604_801 },
    { ...d.escrow, reviewers: [d.escrow.reviewers[0], d.escrow.reviewers[0]] }]) assert.throws(() => paymentDetails({ ...d, escrow }));
  assert.throws(() => paymentDetails({ ...d, maxDeposit: 5000 }), /fixed-price/);

  const file = join(mkdtempSync(join(tmpdir(), 'silkbroad-escrow-')), 'seller.sqlite');
  const journal = new PaymentJournal(file);
  t.after(() => journal.close());
  const reviewer = privateKeyToAccount(generatePrivateKey()), contract = privateKeyToAccount(generatePrivateKey()).address;
  const details = paymentDetails({ chainId: 84532, token, name: 'USDC', version: '2', payTo: payee.address, atomsPerCredit: 1000,
    escrow: { contract, reviewers: [reviewer.address], maxSeconds: 86400 } });
  const sellerKey = generateKeyPairSync('ed25519').privateKey, buyerKey = generateKeyPairSync('ed25519').privateKey;
  const seller = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, payment: sellerPayment({ details, journal }),
    peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }] });
  t.after(() => seller.stop());
  const peer = { id: seller.id, origin: seller.origin };
  const [offer] = await getJSON(seller.origin, LISTINGS);
  assert.deepEqual(offer.body.details.payment.escrow, details.escrow);
  const escrowPay = (opts = {}) => buyerEscrowPayment({ account: payer, chainId: 84532, token, maxAtoms: 3000,
    reviewer: reviewer.address, seconds: 3600, ...opts });
  const refused = async (pay, payOffer = offer) => {
    const job = makeJob(offer, buyerKey, 3, { prompt: 'x' });
    const res = await exchange(seller.origin, JOBS, { method: 'POST', payload: job,
      headers: { 'x-silkbroad-payment': await pay(payOffer, job, envelopeID(job)) } });
    assert.equal(res.statusCode, 402);
    assert.equal((await readJSON(res)).error, 'invalid_payment');
  };
  // A reviewer the seller did not list (the buyer can't pick itself), and a deadline outside now+600 ... now+maxSeconds.
  const rogue = { ...offer, body: { ...offer.body, details: { ...offer.body.details, payment: { ...details,
    escrow: { ...details.escrow, reviewers: [payer.address] } } } } };
  await refused(escrowPay({ reviewer: payer.address }), rogue);
  await refused(escrowPay({ now: () => Math.floor(Date.now() / 1000) - 3200 }));
  const long = { ...offer, body: { ...offer.body, details: { ...offer.body.details, payment: { ...details, escrow: { ...details.escrow, maxSeconds: 604_800 } } } } };
  await refused(escrowPay({ seconds: 90_000 }), long);
  assert.equal(journal.all().length, 0);
  await assert.rejects(escrowPay({ seconds: 90_000 })(offer, makeJob(offer, buyerKey, 3, { prompt: 'x' }), 'ab'.repeat(32)), /longer than the seller takes/);

  // A valid escrow payment: the authorization is to the contract with nonce = escrow id, journaled before the job runs.
  const job = makeJob(offer, buyerKey, 3, { prompt: 'escrowed hello' });
  const { receipt } = await requestJob(peer, offer, job, undefined, undefined, escrowPay());
  const id = envelopeID(job);
  const row = journal.get(id), escrow = journal.escrowOf(id);
  assert.deepEqual([row.state, row.receipt_id, row.atoms, row.payee, escrow.contract, escrow.reviewer],
    ['delivered', envelopeID(receipt), 3000, payee.address, contract, reviewer.address]);
  const terms = escrowTerms({ token, buyer: payer.address, seller: payee.address, reviewer: reviewer.address, value: 3000, deadline: escrow.deadline, jobId: id });
  assert.equal(row.nonce, escrowIdOf(terms));

  // Settlement opens the escrow (never a plain transfer) and finalizes on the token's transfer into the contract.
  const chain = fakeChain({ chainId: 84532, token });
  const s = settler({ journal, account: payee, chainId: 84532, token, pub: chain.client, others: [], wallet: chain.client });
  await s.tick();
  assert.equal(journal.get(id).state, 'submitted');
  const [call] = chain.opened;
  assert.equal(call.address, contract);
  assert.deepEqual(call.args[0], terms);
  assert.equal(call.args[1].validBefore, BigInt(row.valid_before));
  chain.finalizeAll();
  await s.tick();
  assert.equal(journal.get(id).state, 'finalized');
});

test('review escrow verdicts: the reviewer signs pass or fail for exactly the reviewed job\'s escrow (#48)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-verdict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const walletFile = join(dir, 'reviewer.evmkey');
  writeFileSync(walletFile, generatePrivateKey() + '\n', { mode: 0o600 });
  const verdicts = verdictSigner({ walletFile });
  const ed = () => generateKeyPairSync('ed25519').privateKey;
  const sellerKey = ed(), reviewerKey = ed(), buyerKey = ed();
  const seller = publicID(sellerKey);
  const job = sign('job', { requestId: 'r1', seller, input: { prompt: 'hi' } }, buyerKey);
  const receiptFor = output => sign('receipt', { outputHash: sha256(Buffer.from(output)), requestHash: envelopeID(job), seq: 1,
    simulatedCharged: 3, settlement: 'exact-eip3009' }, sellerKey);
  const contract = privateKeyToAccount(generatePrivateKey()).address;
  const escrow = { chainId: 84532, contract, token, buyer: payer.address, seller: payee.address, value: 3000, deadline: 2_000_000_000 };
  const reviewer = reviewService(reviewerKey, { verdicts });
  assert.equal(reviewer.details.verdictSigner, verdicts.address);
  const review = async output => {
    const input = reviewInput({ job, output, receipt: receiptFor(output), escrow });
    reviewer.validate(input);
    let text = '';
    for await (const chunk of reviewer.stream(input, new AbortController().signal)) text += chunk;
    return JSON.parse(text);
  };
  const expectedId = escrowIdOf(escrowTerms({ ...escrow, reviewer: verdicts.address, jobId: envelopeID(job) }));
  for (const [output, pass] of [['{"ok":true}', true], ['not json', false]]) {
    const out = await review(output);
    assert.deepEqual(Object.keys(out).sort(), ['attestation', 'escrowId', 'verdict']);
    assert.equal(out.attestation.body.passes, pass);
    assert.equal(out.escrowId, expectedId);
    assert.equal(await recoverTypedDataAddress({ ...typedVerdict({ chainId: 84532, contract, escrowId: expectedId, pass }),
      signature: out.verdict }), verdicts.address);
  }
  // Without escrow terms the output is the plain attestation; terms on other chains or a reviewer with no key are refused.
  const plain = reviewInput({ job, output: '{}', receipt: receiptFor('{}') });
  let text = '';
  for await (const chunk of reviewer.stream(plain, new AbortController().signal)) text += chunk;
  assert.equal(JSON.parse(text).kind, 'attestation');
  const input = reviewInput({ job, output: '{}', receipt: receiptFor('{}'), escrow });
  assert.throws(() => reviewer.validate({ ...input, escrow: { ...escrow, chainId: 8453 } }), /test networks/);
  assert.throws(() => reviewer.validate({ ...input, escrow: { ...escrow, value: '3000' } }), /escrow value/);
  assert.throws(() => reviewer.validate({ ...input, escrow: { ...escrow, extra: 1 } }), /unexpected or missing/);
  assert.throws(() => reviewService(reviewerKey).validate(input), /signs no escrow verdicts/);

  // serve --review-service --verdict-key names the signer in its offer.
  const { cli, ports, start, stopNodes } = await import('../../support/local-demo.mjs');
  const children = [];
  try {
    const [bind] = await ports(1), key = join(dir, 'node');
    await cli('keygen', '--out', key);
    await start(children, '--bind', bind, '--key', key, '--review-service', '--offer', '1', '--verdict-key', walletFile);
    const [offer] = await getJSON('http://' + bind, LISTINGS);
    assert.equal(offer.body.details.verdictSigner, verdicts.address);
    await assert.rejects(cli('serve', '--bind', bind, '--key', key, '--offer', '1', '--verdict-key', walletFile), /needs --review-service/);
    await assert.rejects(cli('serve', '--bind', bind, '--key', key, '--review-service', '--offer', '1', '--verdict-rpc', 'http://127.0.0.1:9'),
      /--verdict-rpc needs --verdict-key/);
  } finally {
    await stopNodes(children);
  }
});

test('escrow-settle: submits the saved verdict once the escrow is open, refunds only after the deadline (#48)', async () => {
  const { ESCROW_ABI } = await import('./exact.mjs');
  const { settleEscrow } = await import('./escrow.mjs');
  const { escrowSettle } = await import('./cli.mjs');
  const reviewer = privateKeyToAccount(generatePrivateKey()), other = privateKeyToAccount(generatePrivateKey());
  const contract = '0x00000000000000000000000000000000000000E5';
  const escrowTermsOf = deadline => escrowTerms({ token, buyer: payer.address, seller: payee.address, reviewer: reviewer.address,
    value: 3000, deadline, jobId });
  const zero = '0x0000000000000000000000000000000000000000';
  function chain({ deadline = 2_000_000_000, openAfterReads = 0, time = 1_900_000_000 }) {
    const escrowId = escrowIdOf(escrowTermsOf(deadline));
    let reads = 0, state = null;
    const writes = [];
    const pub = {
      getChainId: async () => 84532,
      getBlock: async () => ({ timestamp: BigInt(time) }),
      readContract: async ({ functionName, args }) => {
        assert.equal(functionName, 'escrows');
        assert.equal(args[0], escrowId);
        if (state === null && reads++ >= openAfterReads) state = [token, payer.address, payee.address, reviewer.address, 3000n, BigInt(deadline)];
        return state ?? [zero, zero, zero, zero, 0n, 0n];
      },
      simulateContract: async () => {},
      waitForTransactionReceipt: async ({ hash }) => {
        const { functionName, args } = writes.at(-1);
        const released = functionName === 'settle' && args[1];
        state[4] = 0n;
        return { status: 'success', blockNumber: 7n, logs: [{ address: contract, blockNumber: 7n, logIndex: 0, transactionHash: hash,
          topics: encodeEventTopics({ abi: ESCROW_ABI, eventName: released ? 'Released' : 'Refunded', args: { escrowId } }),
          data: released ? '0x' : encodeAbiParameters([{ type: 'bool' }], [functionName === 'refundExpired']) }] };
      },
    };
    const wallet = { writeContract: async call => { writes.push(call); return '0x' + 'cd'.repeat(32); } };
    return { escrowId, pub, wallet, writes };
  }
  const verdictOf = async (c, pass, signer = reviewer) => readVerdict(JSON.stringify({ chainId: 84532, contract, escrowId: c.escrowId, pass,
    verdict: await signer.signTypedData(typedVerdict({ chainId: 84532, contract, escrowId: c.escrowId, pass })), deadline: 2_000_000_000 }));
  const run = async (c, verdict, extra = {}) => settleEscrow({ verdict, pub: c.pub, wallet: c.wallet, account: payer, sleep: async () => {}, ...extra });

  // Not open yet: refuses without waiting, settles after waiting for the seller to open it.
  let c = chain({ openAfterReads: 2 });
  await assert.rejects(run(c, await verdictOf(c, true)), /not open on chain yet/);
  const waited = [];
  let clock = 0;
  const pass = await run(c, await verdictOf(c, true), { waitSeconds: 60, now: () => (clock += 1000), log: s => waited.push(s) });
  assert.deepEqual([pass.outcome, waited], ['released', ['escrow-waiting', 'escrow-submitted']]);
  assert.equal(c.writes[0].functionName, 'settle');
  assert.deepEqual(c.writes[0].args.slice(0, 2), [c.escrowId, true]);
  assert.equal((await run(c, await verdictOf(c, true))).outcome, 'already-settled');
  assert.equal(c.writes.length, 1);

  // Fail refunds the buyer; a verdict from anyone but the escrow's reviewer never reaches the chain.
  c = chain({});
  await assert.rejects(run(c, await verdictOf(c, true, other)), /not signed by the reviewer/);
  assert.equal(c.writes.length, 0);
  assert.equal((await run(c, await verdictOf(c, false))).outcome, 'refunded');

  // refundExpired only once the chain's clock passed the deadline.
  c = chain({ time: 1_999_999_999 });
  await assert.rejects(run(c, await verdictOf(c, true), { refund: true }), /deadline has not passed/);
  c = chain({ time: 2_000_000_000 });
  assert.equal((await run(c, await verdictOf(c, true), { refund: true })).outcome, 'refunded');
  assert.equal(c.writes[0].functionName, 'refundExpired');

  // Malformed files and mainnet verdicts are refused before any RPC.
  assert.throws(() => readVerdict('{"chainId":84532}'), /no escrow id/);
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-settle-'));
  try {
    const wallet = join(dir, 'w.evmkey'), mainnet = join(dir, 'v.json');
    writeFileSync(wallet, generatePrivateKey());
    writeFileSync(mainnet, JSON.stringify({ ...(await verdictOf(c, true)), chainId: 8453 }));
    await assert.rejects(escrowSettle({ verdictFile: mainnet, walletFile: wallet, rpc: 'http://127.0.0.1:9' }), /only on test networks/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reviewer settles its own verdicts on chain, so a passed seller never waits on the buyer (#207)', async t => {
  const { ESCROW_ABI } = await import('./exact.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-verdict-rpc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const walletFile = join(dir, 'reviewer.evmkey');
  writeFileSync(walletFile, generatePrivateKey() + '\n', { mode: 0o600 });
  const contract = '0x00000000000000000000000000000000000000E5', zero = '0x0000000000000000000000000000000000000000';
  const escrow = { chainId: 84532, contract, token, buyer: payer.address, seller: payee.address, value: 3000, deadline: 2_000_000_000 };
  const writes = [], logs = [];
  let state = null;
  const pub = {
    getChainId: async () => 84532,
    readContract: async () => state ?? [zero, zero, zero, zero, 0n, 0n],
    simulateContract: async () => {},
    waitForTransactionReceipt: async ({ hash }) => {
      const { args } = writes.at(-1);
      state[4] = 0n;
      return { status: 'success', blockNumber: 9n, logs: [{ address: contract, blockNumber: 9n, logIndex: 0, transactionHash: hash,
        topics: encodeEventTopics({ abi: ESCROW_ABI, eventName: args[1] ? 'Released' : 'Refunded', args: { escrowId: args[0] } }),
        data: args[1] ? '0x' : encodeAbiParameters([{ type: 'bool' }], [false]) }] };
    },
  };
  const wallet = { writeContract: async call => { writes.push(call); return '0x' + 'ef'.repeat(32); } };
  const verdicts = verdictSigner({ walletFile, clients: chainId => { assert.equal(chainId, 84532); return { pub, wallet }; },
    log: (status, fields) => logs.push({ status, ...fields }) });
  // Signing a verdict also submits it in the background (settleEscrow waits for the seller to open the escrow).
  state = [token, payer.address, payee.address, verdicts.address, 3000n, 2_000_000_000n];
  const { escrowId } = await verdicts.sign({ escrow, jobId, pass: true });
  assert.equal(escrowId, escrowIdOf(escrowTerms({ ...escrow, reviewer: verdicts.address, jobId })));
  await verdicts.settled();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].functionName, 'settle');
  assert.deepEqual(writes[0].args.slice(0, 2), [escrowId, true]);
  assert.equal(writes[0].account.address, verdicts.address);
  assert.deepEqual(logs.map(l => l.status), ['escrow-submitted', 'escrow-settled']);
  assert.equal(logs.at(-1).outcome, 'released');

  // A failure is reported, never thrown into the review job.
  state = null;
  const failing = verdictSigner({ walletFile, clients: () => ({ pub: { getChainId: async () => 1 }, wallet }), log: (status, fields) => logs.push({ status, ...fields }) });
  await failing.sign({ escrow, jobId, pass: false });
  await failing.settled();
  assert.equal(logs.at(-1).status, 'escrow-settle-failed');
  assert.match(logs.at(-1).error, /different chain/);
  assert.equal(writes.length, 1);
});

test('earnings --pay-rpc: released escrows count as realized, refunded ones nowhere (#209)', async t => {
  const { earnings, journalEscrows } = await import('../../src/earnings.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-earnings-rpc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'journal.sqlite');
  new PaymentJournal(file).close();
  const contract = '0x00000000000000000000000000000000000000E5', zero = '0x0000000000000000000000000000000000000000';
  const id = n => '0x' + String(n).repeat(64);
  const db = new DatabaseSync(file);
  for (const [job, chain, atoms] of [['1', 84532, 1000], ['2', 84532, 2000], ['3', 84532, 4000], ['4', 84532, 8000], ['5', 1, 500]]) {
    db.prepare(`INSERT INTO exact_payments (job_id, nonce, chain_id, token, payer, payee, atoms, valid_before, signature, state, block_number)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, '0x', 'finalized', 100)`).run(job, id(job), chain, token, payer.address, payee.address, atoms);
    db.prepare('INSERT INTO escrow_payments VALUES (?, ?, ?, 0)').run(job, contract, payee.address);
  }
  db.close();
  // 1 released (event two chunks after the open block), 2 refunded, 3 still held, 4 not open; 5 is on another chain.
  const state = { [id(1)]: 0n, [id(2)]: 0n, [id(3)]: 4000n };
  const events = { [id(1)]: [25_000n, 'Released'], [id(2)]: [150n, 'Refunded'] };
  const ranges = [];
  const pub = {
    getChainId: async () => 84532,
    getBlockNumber: async () => 40_000n,
    readContract: async ({ functionName, args: [escrowId] }) => {
      assert.equal(functionName, 'escrows');
      return escrowId in state ? [token, payer.address, payee.address, payee.address, state[escrowId], 0n] : [zero, zero, zero, zero, 0n, 0n];
    },
    getLogs: async ({ address, events: abi, fromBlock, toBlock }) => {
      assert.equal(address, contract);
      assert.deepEqual(abi.map(e => e.name), ['Released', 'Refunded']);
      assert.ok(toBlock - fromBlock < 10_000n);
      ranges.push([fromBlock, toBlock]);
      return Object.entries(events).filter(([, [block]]) => block >= fromBlock && block <= toBlock)
        .map(([escrowId, [, eventName]]) => ({ eventName, args: { escrowId } }));
    },
  };
  const outcomes = await escrowOutcomes({ escrows: journalEscrows(file), pub });
  assert.deepEqual([...outcomes], [['1', 'released'], ['2', 'refunded'], ['3', 'held'], ['4', 'unopened']]);
  assert.deepEqual(ranges.slice(0, 3), [[100n, 10_099n], [10_100n, 20_099n], [20_100n, 30_099n]]);
  const [other, sepolia] = earnings(file, { escrowOutcomes: outcomes });
  assert.deepEqual([other.inEscrow, other.realized], [500, 0]);
  assert.deepEqual([sepolia.realized, sepolia.finalizedTransfers, sepolia.inEscrow, sepolia.inEscrowTransfers, sepolia.refunded,
    sepolia.refundedTransfers, sepolia.earned], [1000, 1, 12000, 2, 2000, 1, 1000]);
});
