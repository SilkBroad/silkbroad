// Fixed-price "exact" payment: one EIP-3009 transferWithAuthorization per job,
// the same token primitive the x402 exact scheme uses. No voucher, facilitator or fee split.
// Tokens move payer -> payee directly, or into an optional ownerless review escrow (#48).
import { DatabaseSync } from 'node:sqlite';
import { encodeAbiParameters, getAddress, keccak256, recoverTypedDataAddress, toBytes } from 'viem';
import { digest, insist, integer } from '../../src/protocol.mjs';

export const TOKEN_ABI = [
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'version', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'DOMAIN_SEPARATOR', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'authorizationState', stateMutability: 'view',
    inputs: [{ type: 'address' }, { type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'transferWithAuthorization', stateMutability: 'nonpayable', outputs: [],
    inputs: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      { name: 'v', type: 'uint8' }, { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' }] },
  { type: 'event', name: 'Transfer', inputs: [{ name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true }, { name: 'value', type: 'uint256', indexed: false }] },
];

// Review escrow (SilkBroad/contracts ReviewEscrow, spec payment.md "Review escrow", #48): the buyer signs the
// authorization to the escrow contract with nonce = escrowId, and the seller opens it after delivery.
const TERMS = { type: 'tuple', name: 't', components: [
  { name: 'token', type: 'address' }, { name: 'buyer', type: 'address' }, { name: 'seller', type: 'address' },
  { name: 'reviewer', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'deadline', type: 'uint64' },
  { name: 'jobId', type: 'bytes32' }] };
export const ESCROW_ABI = [
  { type: 'function', name: 'open', stateMutability: 'nonpayable', outputs: [{ name: 'escrowId', type: 'bytes32' }],
    inputs: [TERMS, { type: 'tuple', name: 'a', components: [
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'v', type: 'uint8' },
      { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' }] }] },
  { type: 'function', name: 'escrowIdOf', stateMutability: 'pure', inputs: [TERMS], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'escrows', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [
    { name: 'token', type: 'address' }, { name: 'buyer', type: 'address' }, { name: 'seller', type: 'address' },
    { name: 'reviewer', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'deadline', type: 'uint64' }] },
  { type: 'function', name: 'settle', stateMutability: 'nonpayable', outputs: [], inputs: [
    { name: 'escrowId', type: 'bytes32' }, { name: 'pass', type: 'bool' }, { name: 'v', type: 'uint8' },
    { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' }] },
  { type: 'function', name: 'refundExpired', stateMutability: 'nonpayable', outputs: [],
    inputs: [{ name: 'escrowId', type: 'bytes32' }] },
  { type: 'event', name: 'Released', inputs: [{ name: 'escrowId', type: 'bytes32', indexed: true }] },
  { type: 'event', name: 'Refunded', inputs: [{ name: 'escrowId', type: 'bytes32', indexed: true },
    { name: 'timedOut', type: 'bool', indexed: false }] },
];
// Terms of one escrow: { token, buyer, seller, reviewer, value, deadline, jobId } (value and deadline as integers,
// jobId the reviewed job's envelope ID). The escrow id commits to all of them.
export function escrowTerms({ token, buyer, seller, reviewer, value, deadline, jobId }) {
  digest(jobId, 'job id');
  return { token: getAddress(token), buyer: getAddress(buyer), seller: getAddress(seller), reviewer: getAddress(reviewer),
    value: BigInt(value), deadline: BigInt(deadline), jobId: '0x' + jobId };
}
export const escrowIdOf = terms => keccak256(encodeAbiParameters([TERMS], [terms]));

// The reviewer's EIP-712 verdict on one escrow (ReviewEscrow.settle): pass releases to the seller, fail refunds the buyer.
export function typedVerdict({ chainId, contract, escrowId, pass }) {
  insist(typeof pass === 'boolean', 'verdict must be pass or fail');
  return { domain: { name: 'SilkBroad ReviewEscrow', version: '1', chainId: integer(chainId, 1, Number.MAX_SAFE_INTEGER, 'chain id'),
    verifyingContract: getAddress(contract) },
  types: { Verdict: [{ name: 'escrowId', type: 'bytes32' }, { name: 'pass', type: 'bool' }] },
  primaryType: 'Verdict', message: { escrowId, pass } };
}

const TYPES = { TransferWithAuthorization: [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
] };

// One authorization per signed job envelope: the token rejects a reused nonce,
// so the same job cannot be paid twice even if the journal is lost.
export function paymentNonce(jobId) {
  digest(jobId, 'job id');
  return keccak256(toBytes('SilkBroad exact payment v1\n' + jobId));
}

// nonce: the escrow id for an escrow payment; otherwise derived from the job ID.
export function typedAuthorization({ chainId, token, name, version, from, to, atoms, validAfter, validBefore, jobId, nonce }) {
  integer(chainId, 1, Number.MAX_SAFE_INTEGER, 'chain id');
  integer(atoms, 1, 1_000_000_000, 'payment atoms');
  integer(validAfter, 0, validBefore - 1, 'validAfter');
  return {
    domain: { name, version, chainId, verifyingContract: getAddress(token) },
    types: TYPES, primaryType: 'TransferWithAuthorization',
    message: { from: getAddress(from), to: getAddress(to), value: BigInt(atoms),
      validAfter: BigInt(validAfter), validBefore: BigInt(validBefore), nonce: nonce ?? paymentNonce(jobId) },
  };
}

// Seller-side check before delivering: the signature must be the payer's and
// must bind this exact job, payee, token, chain and amount.
export async function checkAuthorization(expected, signature, now) {
  const typed = typedAuthorization(expected);
  insist(now >= expected.validAfter && now + 60 < expected.validBefore, 'authorization window too short or not started');
  const signer = await recoverTypedDataAddress({ ...typed, signature });
  insist(signer === typed.message.from, 'authorization not signed by payer');
  return typed;
}

const STATES = ['signed', 'delivered', 'submitted', 'finalized'];

// Durable record, one row per job. State only moves forward. WAL keeps each commit to one fsync (a rollback
// journal costs four plus an unlink), so a settler writing hundreds of rows a tick does not stall on slow disks (#264).
// Like any WAL database it must live on a local disk, not a network mount.
export class PaymentJournal {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS exact_payments (
        job_id TEXT PRIMARY KEY, nonce TEXT NOT NULL UNIQUE, chain_id INTEGER NOT NULL, token TEXT NOT NULL,
        payer TEXT NOT NULL, payee TEXT NOT NULL, atoms INTEGER NOT NULL, valid_before INTEGER NOT NULL,
        signature TEXT NOT NULL, state TEXT NOT NULL, receipt_id TEXT UNIQUE, tx_hash TEXT UNIQUE,
        block_number INTEGER, block_hash TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS prepaid (
        job_id TEXT PRIMARY KEY REFERENCES exact_payments(job_id), buyer TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS credit_spends (
        job_id TEXT PRIMARY KEY, prepay_job_id TEXT NOT NULL REFERENCES prepaid(job_id), atoms INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved', 'spent'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS escrow_payments (
        job_id TEXT PRIMARY KEY REFERENCES exact_payments(job_id), contract TEXT NOT NULL, reviewer TEXT NOT NULL,
        deadline INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS authorization_windows (
        job_id TEXT PRIMARY KEY REFERENCES exact_payments(job_id), valid_after INTEGER NOT NULL
      ) STRICT;
    `);
    // A reservation left by a crash belongs to a job that was never delivered: give it back.
    this.db.exec("DELETE FROM credit_spends WHERE state = 'reserved'");
  }
  close() { this.db.close(); }
  get(jobId) { return this.db.prepare('SELECT * FROM exact_payments WHERE job_id = ?').get(jobId); }
  all() { return this.db.prepare('SELECT * FROM exact_payments ORDER BY rowid').all(); }
  pending() { return this.db.prepare("SELECT * FROM exact_payments WHERE state != 'finalized' ORDER BY rowid").all(); }

  // Prepaid credit (#66): a prepay row's atoms cover several jobs from one buyer key.
  prepay({ jobId, buyer, atoms }) {
    this.db.prepare('INSERT INTO prepaid (job_id, buyer) VALUES (?, ?)').run(jobId, buyer);
    this.db.prepare("INSERT INTO credit_spends (job_id, prepay_job_id, atoms, state) VALUES (?, ?, ?, 'reserved')").run(jobId, jobId, atoms);
  }
  spendOf(jobId) { return this.db.prepare('SELECT * FROM credit_spends WHERE job_id = ?').get(jobId); }
  // Reserves atoms from the buyer's oldest delivered prepayment with enough left; throws if none.
  spend({ jobId, buyer, atoms, chainId, token, payee }) {
    const row = this.db.prepare(`SELECT p.job_id, e.atoms - COALESCE((SELECT SUM(s.atoms) FROM credit_spends s
        WHERE s.prepay_job_id = p.job_id), 0) AS remaining
      FROM prepaid p JOIN exact_payments e ON e.job_id = p.job_id
      WHERE p.buyer = ? AND e.state != 'signed' AND e.chain_id = ? AND e.token = ? AND e.payee = ? AND remaining >= ?
      ORDER BY p.rowid LIMIT 1`).get(buyer, chainId, getAddress(token), getAddress(payee), atoms);
    insist(row, 'no prepaid credit left');
    this.db.prepare("INSERT INTO credit_spends (job_id, prepay_job_id, atoms, state) VALUES (?, ?, ?, 'reserved')").run(jobId, row.job_id, atoms);
  }
  // Metered jobs (#104, #106): reserve the whole remaining balance of the buyer's oldest delivered prepayment that
  // still covers at least minAtoms; returns the atoms reserved. settle() then keeps only the metered charge.
  reserveAll({ jobId, buyer, minAtoms, chainId, token, payee }) {
    const row = this.db.prepare(`SELECT p.job_id, e.atoms - COALESCE((SELECT SUM(s.atoms) FROM credit_spends s
        WHERE s.prepay_job_id = p.job_id), 0) AS remaining
      FROM prepaid p JOIN exact_payments e ON e.job_id = p.job_id
      WHERE p.buyer = ? AND e.state != 'signed' AND e.chain_id = ? AND e.token = ? AND e.payee = ? AND remaining >= ?
      ORDER BY p.rowid LIMIT 1`).get(buyer, chainId, getAddress(token), getAddress(payee), minAtoms);
    insist(row, 'no prepaid credit left');
    this.db.prepare("INSERT INTO credit_spends (job_id, prepay_job_id, atoms, state) VALUES (?, ?, ?, 'reserved')").run(jobId, row.job_id, row.remaining);
    return row.remaining;
  }
  // Turns a reservation into a spend of exactly `atoms` (never more than was reserved); the rest is credit again.
  settle(jobId, atoms) {
    const spend = this.spendOf(jobId);
    insist(spend && spend.state === 'reserved' && Number.isSafeInteger(atoms) && atoms >= 0 && atoms <= spend.atoms, 'charge exceeds the reserved credit');
    this.db.prepare("UPDATE credit_spends SET atoms = ?, state = 'spent' WHERE job_id = ? AND state = 'reserved'").run(atoms, jobId);
  }
  spent(jobId) { this.db.prepare("UPDATE credit_spends SET state = 'spent' WHERE job_id = ? AND state = 'reserved'").run(jobId); }
  release(jobId) { this.db.prepare("DELETE FROM credit_spends WHERE job_id = ? AND state = 'reserved'").run(jobId); }
  // Prepaid atoms not yet drawn, per buyer key.
  credit(buyer) {
    return this.db.prepare(`SELECT COALESCE(SUM(e.atoms), 0) - COALESCE((SELECT SUM(s.atoms) FROM credit_spends s
      JOIN prepaid q ON q.job_id = s.prepay_job_id WHERE q.buyer = ?), 0) AS remaining
      FROM prepaid p JOIN exact_payments e ON e.job_id = p.job_id WHERE p.buyer = ?`).get(buyer, buyer).remaining;
  }

  // Balance reported to the buyer (#66): prepaid atoms not yet drawn for this buyer key and seller terms,
  // counting delivered prepayments plus the in-flight job's own prepayment as if it is delivered.
  balance({ buyer, chainId, token, payee, jobId }) {
    return this.db.prepare(`SELECT COALESCE(SUM(e.atoms - COALESCE((SELECT SUM(s.atoms) FROM credit_spends s
        WHERE s.prepay_job_id = p.job_id), 0)), 0) AS remaining
      FROM prepaid p JOIN exact_payments e ON e.job_id = p.job_id
      WHERE p.buyer = ? AND (e.state != 'signed' OR e.job_id = ?) AND e.chain_id = ? AND e.token = ? AND e.payee = ?`)
      .get(buyer, jobId, chainId, getAddress(token), getAddress(payee)).remaining;
  }

  // escrow { contract, reviewer, deadline }: the authorization pays the escrow contract (nonce = escrow id) and
  // settlement opens the escrow for payee instead of transferring to it.
  // nonce and validAfter (x402, #280): a payer-chosen nonce and window start; settlement passes validAfter back.
  sign({ jobId, chainId, token, payer, payee, atoms, validBefore, signature, escrow, nonce: given, validAfter = 0 }) {
    insist(given === undefined || escrow === undefined, 'an escrow payment uses the escrow id as nonce');
    const nonce = given !== undefined ? given : escrow === undefined ? paymentNonce(jobId) : escrowIdOf(escrowTerms({ token, buyer: payer, seller: payee,
      reviewer: escrow.reviewer, value: atoms, deadline: escrow.deadline, jobId }));
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`INSERT INTO exact_payments
        (job_id, nonce, chain_id, token, payer, payee, atoms, valid_before, signature, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'signed')`)
        .run(jobId, nonce, chainId, getAddress(token), getAddress(payer), getAddress(payee), atoms, validBefore, signature);
      if (escrow !== undefined) this.db.prepare('INSERT INTO escrow_payments (job_id, contract, reviewer, deadline) VALUES (?, ?, ?, ?)')
        .run(jobId, getAddress(escrow.contract), getAddress(escrow.reviewer), escrow.deadline);
      if (validAfter !== 0) this.db.prepare('INSERT INTO authorization_windows (job_id, valid_after) VALUES (?, ?)').run(jobId, validAfter);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  validAfterOf(jobId) { return this.db.prepare('SELECT valid_after FROM authorization_windows WHERE job_id = ?').get(jobId)?.valid_after ?? 0; }
  escrowOf(jobId) { return this.db.prepare('SELECT * FROM escrow_payments WHERE job_id = ?').get(jobId); }
  advance(jobId, state, fields = {}) {
    const row = this.get(jobId);
    insist(row, 'unknown job');
    insist(STATES.indexOf(state) === STATES.indexOf(row.state) + 1, 'payment state must advance one step: ' + row.state + ' -> ' + state);
    const allowed = { delivered: ['receipt_id'], submitted: ['tx_hash'], finalized: ['block_number', 'block_hash'] }[state];
    insist(allowed.every(name => fields[name] !== undefined) && Object.keys(fields).length === allowed.length, 'wrong fields for ' + state);
    const sets = ['state = ?', ...allowed.map(name => name + ' = ?')].join(', ');
    this.db.prepare('UPDATE exact_payments SET ' + sets + ' WHERE job_id = ?').run(state, ...allowed.map(n => fields[n]), jobId);
  }
}
