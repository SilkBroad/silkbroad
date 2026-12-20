// SPDX-License-Identifier: Apache-2.0
// Live batching run (#66): a local seller and buyer node, N one-shot buys that share one prepaid
// test-token authorization, then (with --rpc) wait until the seller has settled it on chain and finalized.
//
//   node live-batch.mjs --wallets DIR --journal FILE [--jobs 3] [--rpc URL --rpc2 URL] [--timeout-min 45]
//
// DIR holds buyer.evmkey and seller.evmkey (test-only wallets). Without --rpc nothing goes on chain:
// the run stops once all jobs are delivered on one authorization.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { PaymentJournal } from './exact.mjs';

const { values: o } = parseArgs({ options: {
  wallets: { type: 'string' }, journal: { type: 'string' }, jobs: { type: 'string', default: '3' },
  rpc: { type: 'string' }, rpc2: { type: 'string' }, token: { type: 'string', default: '0x4ed1ff679e295d36af42a40087878bce203062ac' },
  'timeout-min': { type: 'string', default: '45' },
} });
if (!o.wallets || !o.journal) throw new Error('usage: live-batch.mjs --wallets DIR --journal FILE [--jobs N] [--rpc URL --rpc2 URL]');
const jobs = Number(o.jobs);
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 1000) throw new Error('--jobs must be 1-1000');

const { cli, eventually, withNodes } = await import('../../support/local-demo.mjs');
const creditFile = join(mkdtempSync(join(tmpdir(), 'silkbroad-live-batch-')), 'credit.json');
const pay = ['--pay', 'base-sepolia', '--pay-token', o.token];
const rpc = o.rpc ? ['--pay-rpc', o.rpc, ...(o.rpc2 ? ['--pay-rpc2', o.rpc2] : [])] : [];
const rows = () => { const j = new PaymentJournal(o.journal); try { return j.all(); } finally { j.close(); } };
const log = data => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }));

await withNodes(async n => {
  await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'buyer view');
  for (let i = 0; i < jobs; i++) {
    const receipt = JSON.parse((await cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
      '--cap', '3', '--prompt', 'live batched job ' + i, ...pay, '--pay-wallet', join(o.wallets, 'buyer.evmkey'),
      '--pay-max', '3000', '--pay-batch', String(jobs), '--pay-credit', creditFile)).trim().split('\n').pop());
    log({ job: i, settlement: receipt.body.settlement, creditLeft: Object.values(JSON.parse(readFileSync(creditFile, 'utf8')))[0] });
  }
  const deadline = Date.now() + Number(o['timeout-min']) * 60_000;
  for (;;) {
    const r = rows().map(x => ({ atoms: x.atoms, state: x.state, tx: x.tx_hash ?? null, block: x.block_number ?? null }));
    log({ payments: r });
    if (r.every(x => x.state === (rpc.length ? 'finalized' : 'delivered'))) break;
    if (Date.now() > deadline) throw new Error('payment not ' + (rpc.length ? 'finalized' : 'delivered') + ' in time');
    await new Promise(res => setTimeout(res, 30_000));
  }
}, { sellerArgs: [...pay, '--pay-wallet', join(o.wallets, 'seller.evmkey'), '--pay-journal', o.journal,
  '--pay-batch', String(jobs), ...rpc] });
