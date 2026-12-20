// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { earnings, journalEscrows } from '../src/earnings.mjs';

const TOKEN = '0x4ed1Ff679E295d36AF42a40087878BcE203062ac';
const SELLER = '0xa5027D273FDCc75aa300fB4164b10B8daC8b99F4';
const BUYER = '0xa1680C44Bf45F9948906C8B23C1DDEC1e4A4065c';

// Same schema as integration/testnet-payment/exact.mjs PaymentJournal.
function journal(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE exact_payments (
      job_id TEXT PRIMARY KEY, nonce TEXT NOT NULL UNIQUE, chain_id INTEGER NOT NULL, token TEXT NOT NULL,
      payer TEXT NOT NULL, payee TEXT NOT NULL, atoms INTEGER NOT NULL, valid_before INTEGER NOT NULL,
      signature TEXT NOT NULL, state TEXT NOT NULL, receipt_id TEXT UNIQUE, tx_hash TEXT UNIQUE,
      block_number INTEGER, block_hash TEXT) STRICT;
    CREATE TABLE prepaid (job_id TEXT PRIMARY KEY REFERENCES exact_payments(job_id), buyer TEXT NOT NULL) STRICT;
    CREATE TABLE credit_spends (job_id TEXT PRIMARY KEY, prepay_job_id TEXT NOT NULL REFERENCES prepaid(job_id),
      atoms INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('reserved', 'spent'))) STRICT;
    CREATE TABLE escrow_payments (job_id TEXT PRIMARY KEY REFERENCES exact_payments(job_id), contract TEXT NOT NULL,
      reviewer TEXT NOT NULL, deadline INTEGER NOT NULL) STRICT;`);
  const add = (id, state, atoms, chain = 84532) => db.prepare(`INSERT INTO exact_payments
    (job_id, nonce, chain_id, token, payer, payee, atoms, valid_before, signature, state) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '0x', ?)`)
    .run(id, 'n-' + id, chain, TOKEN, BUYER, SELLER, atoms, state);
  add('a', 'finalized', 3000);
  add('b', 'submitted', 1000);
  add('c', 'delivered', 2000);
  add('d', 'signed', 5000); // never delivered: counts nowhere
  add('p', 'finalized', 9000); // prepaid three jobs, two spent so far
  db.prepare("INSERT INTO prepaid VALUES ('p', 'buyer-key')").run();
  db.prepare("INSERT INTO credit_spends VALUES ('p', 'p', 3000, 'spent'), ('j2', 'p', 3000, 'spent')").run();
  add('x', 'finalized', 700, 1);
  add('e', 'finalized', 4000); // paid into a review escrow: held by the contract, not realized
  add('f', 'submitted', 600); // escrow payment still in flight
  db.prepare("INSERT INTO escrow_payments VALUES ('e', '0xescrow', '0xreviewer', 0), ('f', '0xescrow', '0xreviewer', 0)").run();
  db.close();
}

test('earnings: finalized minus owed prepaid credit, in-flight and escrowed apart, per chain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'earnings-'));
  try {
    const file = join(dir, 'journal.sqlite');
    journal(file);
    const rows = earnings(file);
    assert.deepEqual(rows, [
      { chainId: 1, token: TOKEN, payee: SELLER, realized: 700, finalizedTransfers: 1, inFlight: 0, inFlightTransfers: 0, inEscrow: 0, inEscrowTransfers: 0, owedCredit: 0, earned: 700 },
      { chainId: 84532, token: TOKEN, payee: SELLER, realized: 12000, finalizedTransfers: 2, inFlight: 3600, inFlightTransfers: 3, inEscrow: 4000, inEscrowTransfers: 1, owedCredit: 3000, earned: 9000 },
    ]);
    const out = JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', 'earnings', '--pay-journal', file], { encoding: 'utf8' }));
    assert.deepEqual(out, rows);
    assert.throws(() => earnings(join(dir, 'missing.sqlite')), /payment journal not found/);

    // #209: with on-chain escrow outcomes (earnings --pay-rpc), a released escrow is realized, a refunded one counts nowhere.
    assert.deepEqual(journalEscrows(file), [{ jobId: 'e', chainId: 84532, contract: '0xescrow', escrowId: 'n-e', blockNumber: null }]);
    const row = outcome => earnings(file, { escrowOutcomes: new Map([['e', outcome]]) })[1];
    assert.deepEqual([row('released').realized, row('released').finalizedTransfers, row('released').inEscrow, row('released').earned], [16000, 3, 0, 13000]);
    assert.deepEqual([row('refunded').realized, row('refunded').inEscrow, row('refunded').refunded, row('refunded').refundedTransfers], [12000, 0, 4000, 1]);
    assert.deepEqual([row('held').realized, row('held').inEscrow, row('held').inEscrowTransfers, row('held').refunded], [12000, 4000, 1, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
