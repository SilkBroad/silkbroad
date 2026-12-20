// SPDX-License-Identifier: Apache-2.0
// Problem reports and refunds (#289, spec claims.md): claims, resolutions, POST /v1/claims, unresolved-claim reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { checkClaim, checkResolution, claimBook, createClaim, createResolution, sendClaim } from '../src/claims.mjs';
import { checkReport, createReport } from '../src/moderation.mjs';
import { startNode } from '../src/node.mjs';
import { canonical, clock, envelopeID, publicID } from '../src/protocol.mjs';
import { exchange, getJSON, LISTINGS, CLAIMS } from '../src/transport.mjs';

const run = promisify(execFile);
const key = () => generateKeyPairSync('ed25519').privateKey;
const tmp = () => mkdtempSync(join(tmpdir(), 'claims-'));

async function seller(t, claims, extra = {}) {
  const sellerKey = key(), buyerKey = key();
  const node = await startNode({ key: sellerKey, listen: '127.0.0.1:0', price: 3, claims,
    peers: [{ id: publicID(buyerKey), origin: 'http://127.0.0.1:9' }], ...extra });
  t.after(() => node.stop());
  const [offer] = (await getJSON(node.origin, LISTINGS)).filter(l => l.body.side === 'offer');
  const peer = { id: node.id, origin: node.origin };
  const job = makeJob(offer, buyerKey, 3, { prompt: 'hello' });
  const { receipt } = await requestJob(peer, offer, job);
  return { node, offer, peer, job, receipt, sellerKey, buyerKey };
}

test('claims: a discretionary seller stores the claim, answers pending, then its signed answer', async t => {
  const dir = tmp();
  const s = await seller(t, { dir, policy: { window: 86400, refund: 'discretionary' } });
  assert.deepEqual(s.offer.body.details.claims, { window: 86400, refund: 'discretionary' });
  const claim = createClaim(s.buyerKey, { job: s.job, receipt: s.receipt, problem: 'wrong-output', note: 'not what I asked' });
  checkClaim(claim, { seller: s.node.id, atomsPerCredit: null });
  assert.deepEqual(await sendClaim({ origin: s.node.origin, claim }), { status: 'pending', claimId: envelopeID(claim) });
  const book = claimBook(dir);
  assert.equal(book.list().length, 1);
  book.resolve(createResolution(s.sellerKey, claim, { outcome: 'none', note: 'output matches the prompt' }));
  const answer = await sendClaim({ origin: s.node.origin, claim });
  assert.equal(answer.status, 'resolved');
  assert.equal(answer.resolution.body.outcome, 'none');
  // A second claim on the same job gets the first one's answer; nothing new is stored.
  const again = createClaim(s.buyerKey, { job: s.job, receipt: s.receipt, problem: 'other', note: 'again' }, clock() + 1);
  const second = await sendClaim({ origin: s.node.origin, claim: again }).catch(e => e);
  assert.ok(second instanceof Error, 'the first claim\'s resolution does not match a different claim');
  assert.equal(readdirSync(dir).length, 2);
});

test('claims: refusals (unpaid refund, foreign key, other seller, outside window) and none policy', async t => {
  const s = await seller(t, { dir: tmp(), policy: { window: 3600, refund: 'none' } });
  const post = async claim => (await exchange(s.node.origin, CLAIMS, { method: 'POST', payload: claim })).statusCode;
  // Unpaid offer: no refund may be asked.
  assert.equal(await post(createClaim(s.buyerKey, { job: s.job, receipt: s.receipt, problem: 'incomplete', refund: 1 })), 400);
  // Signed by someone other than the job's buyer.
  assert.throws(() => createClaim(key(), { job: s.job, receipt: s.receipt, problem: 'incomplete' }), /job's buyer/);
  // A job for another seller.
  const other = await seller(t, { dir: tmp() });
  assert.equal(await post(createClaim(other.buyerKey, { job: other.job, receipt: other.receipt, problem: 'other' })), 400);
  // Receipt is required except for not-delivered.
  assert.throws(() => createClaim(s.buyerKey, { job: s.job, problem: 'wrong-output' }), /not-delivered/);
  // A `none` policy answers at once with a signed no-refund.
  const claim = createClaim(s.buyerKey, { job: s.job, receipt: s.receipt, problem: 'incomplete', note: 'cut short' });
  const answer = await sendClaim({ origin: s.node.origin, claim });
  assert.equal(answer.resolution.body.outcome, 'none');
  checkResolution(answer.resolution, claim);
  // Outside the 1 h window: 410.
  const late = await seller(t, { dir: tmp(), policy: { window: 3600, refund: 'full' } });
  const now = clock();
  const oldJob = makeJob(late.offer, late.buyerKey, 3, { prompt: 'x' }, { now: now - 7200 });
  const claimOld = createClaim(late.buyerKey, { job: oldJob, problem: 'not-delivered' }, now);
  assert.equal((await exchange(late.node.origin, CLAIMS, { method: 'POST', payload: claimOld })).statusCode, 410);
  const fresh = makeJob(late.offer, late.buyerKey, 3, { prompt: 'y' });
  const claimFresh = createClaim(late.buyerKey, { job: fresh, problem: 'not-delivered' }, now);
  assert.equal((await exchange(late.node.origin, CLAIMS, { method: 'POST', payload: claimFresh })).statusCode, 202);
});

test('claims: no claims directory means no claims route', async t => {
  const s = await seller(t, undefined);
  assert.equal(s.offer.body.details.claims, undefined);
  const claim = createClaim(s.buyerKey, { job: s.job, receipt: s.receipt, problem: 'other' });
  assert.equal((await exchange(s.node.origin, CLAIMS, { method: 'POST', payload: claim })).statusCode, 404);
});

test('resolutions: refunded needs a tx, none needs refund 0, only the seller signs', async () => {
  const sellerKey = key(), buyerKey = key();
  const job = makeJob({ body: { service: 'inference/prompt-v1' }, publicKey: publicID(sellerKey) }, buyerKey, 3, { prompt: 'x' });
  const claim = createClaim(buyerKey, { job, problem: 'not-delivered', refund: 3000 });
  const tx = '0x' + 'ab'.repeat(32);
  checkResolution(createResolution(sellerKey, claim, { outcome: 'refunded', refund: 3000, tx }), claim);
  assert.throws(() => createResolution(sellerKey, claim, { outcome: 'refunded', refund: 3000 }), /transaction hash/);
  assert.throws(() => createResolution(sellerKey, claim, { outcome: 'none', refund: 5 }), /refund/);
  assert.throws(() => createResolution(buyerKey, claim, { outcome: 'none' }), /seller/);
  // unresolved-claim report: carries the claim and the no-refund answer; a refunded answer makes it invalid.
  const none = createResolution(sellerKey, claim, { outcome: 'none' });
  const report = createReport(buyerKey, { subjectType: 'peer', subject: publicID(sellerKey), reason: 'unresolved-claim', claim, resolution: none });
  checkReport(report);
  const refunded = createResolution(sellerKey, claim, { outcome: 'refunded', refund: 1, tx });
  assert.throws(() => createReport(buyerKey, { subjectType: 'peer', subject: publicID(sellerKey), reason: 'unresolved-claim', claim, resolution: refunded }), /resolved/);
  assert.throws(() => createReport(key(), { subjectType: 'peer', subject: publicID(sellerKey), reason: 'unresolved-claim', claim }), /own claim/);
});

test('CLI: serve --claims-dir, claim, claims --resolve, claim --claim re-sends', async t => {
  const dir = tmp(), files = tmp();
  const s = await seller(t, { dir });
  const write = (name, value) => { const f = join(files, name); writeFileSync(f, canonical(value) + '\n'); return f; };
  const buyerFile = join(files, 'buyer.pem'), sellerFile = join(files, 'seller.pem');
  writeFileSync(buyerFile, s.buyerKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(sellerFile, s.sellerKey.export({ type: 'pkcs8', format: 'pem' }));
  const cli = async (...args) => JSON.parse((await run(process.execPath, ['--no-warnings', 'src/cli.mjs', ...args])).stdout.trim().split('\n').at(-1));
  const peer = `${s.node.id}@${s.node.origin}`;
  const claimFile = join(files, 'claim.json');
  const pending = await cli('claim', '--key', buyerFile, '--peer', peer, '--job', write('job.json', s.job), '--receipt', write('receipt.json', s.receipt),
    '--problem', 'wrong-output', '--note', 'wrong language', '--claim-out', claimFile);
  assert.equal(pending.status, 'pending');
  const [listed] = (await run(process.execPath, ['--no-warnings', 'src/cli.mjs', 'claims', '--dir', dir])).stdout.trim().split('\n').map(JSON.parse);
  assert.equal(listed.status, 'pending');
  assert.equal(listed.problem, 'wrong-output');
  const resolution = await cli('claims', '--dir', dir, '--key', sellerFile, '--resolve', listed.jobId, '--outcome', 'none', '--note', 'it was English');
  assert.equal(resolution.kind, 'resolution');
  const answer = await cli('claim', '--peer', peer, '--claim', claimFile);
  assert.deepEqual(answer, resolution);
  const report = await cli('report', '--key', buyerFile, '--reason', 'unresolved-claim', '--claim', claimFile,
    '--offer', write('offer.json', s.offer), '--resolution', write('resolution.json', resolution));
  checkReport(report);
});
