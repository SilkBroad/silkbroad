// SPDX-License-Identifier: Apache-2.0
// Seller earnings from a payment journal (#98). Read-only; no RPC, no npm deps.
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { insist } from './protocol.mjs';

const IN_FLIGHT = ['delivered', 'submitted'];

// One row per chain/token/payee. Atoms are integers in the token's smallest unit.
// realized: finalized transfers. inFlight: delivered or submitted, not yet final (signed-only rows were never
// delivered, so they count nowhere). owedCredit: finalized prepayments not yet spent on jobs, still owed to buyers.
// inEscrow: finalized payments into a review escrow (#48); the contract holds them and may refund the buyer, so they
// are not realized. earned = realized - owedCredit: what the seller may treat as its own.
// escrowOutcomes (#209, from `earnings --pay-rpc`): job id -> on-chain escrow state. A 'released' escrow paid the seller,
// so it moves into realized; a 'refunded' one went back to the buyer and counts only under refunded/refundedTransfers.
export function earnings(journalFile, { escrowOutcomes } = {}) {
  insist(existsSync(journalFile), 'payment journal not found');
  const db = new DatabaseSync(journalFile, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    insist(tables.has('exact_payments'), 'not a payment journal');
    const owed = tables.has('prepaid') && tables.has('credit_spends')
      ? `(SELECT COALESCE(SUM(e2.atoms - COALESCE((SELECT SUM(s.atoms) FROM credit_spends s WHERE s.prepay_job_id = p.job_id), 0)), 0)
          FROM prepaid p JOIN exact_payments e2 ON e2.job_id = p.job_id
          WHERE e2.state = 'finalized' AND e2.chain_id = e.chain_id AND e2.token = e.token AND e2.payee = e.payee)`
      : '0';
    const escrowed = tables.has('escrow_payments') ? 'EXISTS (SELECT 1 FROM escrow_payments x WHERE x.job_id = e.job_id)' : '0';
    const rows = db.prepare(`SELECT e.chain_id AS chainId, e.token, e.payee,
        SUM(CASE WHEN e.state = 'finalized' AND NOT ${escrowed} THEN e.atoms ELSE 0 END) AS realized,
        SUM(CASE WHEN e.state = 'finalized' AND NOT ${escrowed} THEN 1 ELSE 0 END) AS finalizedTransfers,
        SUM(CASE WHEN e.state IN (${IN_FLIGHT.map(() => '?').join(', ')}) THEN e.atoms ELSE 0 END) AS inFlight,
        SUM(CASE WHEN e.state IN (${IN_FLIGHT.map(() => '?').join(', ')}) THEN 1 ELSE 0 END) AS inFlightTransfers,
        SUM(CASE WHEN e.state = 'finalized' AND ${escrowed} THEN e.atoms ELSE 0 END) AS inEscrow,
        SUM(CASE WHEN e.state = 'finalized' AND ${escrowed} THEN 1 ELSE 0 END) AS inEscrowTransfers,
        ${owed} AS owedCredit
      FROM exact_payments e GROUP BY e.chain_id, e.token, e.payee ORDER BY e.chain_id, e.token, e.payee`)
      .all(...IN_FLIGHT, ...IN_FLIGHT);
    if (escrowOutcomes !== undefined) {
      const key = r => [r.chainId, r.token, r.payee].join('|');
      const groups = new Map(rows.map(row => [key(row), Object.assign(row, { refunded: 0, refundedTransfers: 0 })]));
      for (const e of finalizedEscrows(db, tables)) {
        const outcome = escrowOutcomes.get(e.jobId), row = groups.get(key(e));
        if (outcome !== 'released' && outcome !== 'refunded') continue;
        row.inEscrow -= e.atoms;
        row.inEscrowTransfers -= 1;
        if (outcome === 'released') { row.realized += e.atoms; row.finalizedTransfers += 1; }
        else { row.refunded += e.atoms; row.refundedTransfers += 1; }
      }
    }
    return rows.map(row => ({ ...row, earned: row.realized - row.owedCredit }));
  } finally {
    db.close();
  }
}

function finalizedEscrows(db, tables) {
  if (!tables.has('escrow_payments')) return [];
  return db.prepare(`SELECT e.job_id AS jobId, e.chain_id AS chainId, e.token, e.payee, e.atoms, e.nonce AS escrowId,
      x.contract, e.block_number AS blockNumber
    FROM exact_payments e JOIN escrow_payments x ON x.job_id = e.job_id WHERE e.state = 'finalized' ORDER BY e.rowid`).all();
}

// Finalized escrow payments to look up on chain: { jobId, chainId, contract, escrowId, blockNumber (the open tx) }.
// The journal's nonce of an escrow row is its escrow id (exact.mjs).
export function journalEscrows(journalFile) {
  insist(existsSync(journalFile), 'payment journal not found');
  const db = new DatabaseSync(journalFile, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    return finalizedEscrows(db, tables).map(({ jobId, chainId, contract, escrowId, blockNumber }) => ({ jobId, chainId, contract, escrowId, blockNumber }));
  } finally {
    db.close();
  }
}
