// SPDX-License-Identifier: Apache-2.0
// Buyer spend limits (#108): a daily total and a per-seller daily cap, counted in the same credits as --cap,
// from a local journal. No central rule: each buyer caps its own risk from seller-side metering.
import { DatabaseSync } from 'node:sqlite';
import { insist, integer, MAX_CREDITS } from './protocol.mjs';

export const utcDay = ms => new Date(ms).toISOString().slice(0, 10);

export class SpendLimits {
  #db;
  #now;
  constructor(filename, { dailyCap, sellerDailyCap, now = Date.now } = {}) {
    insist(typeof filename === 'string' && filename.length > 0, 'spend limits need a journal file');
    insist(dailyCap !== undefined || sellerDailyCap !== undefined, 'set a daily cap or a seller daily cap');
    if (dailyCap !== undefined) integer(dailyCap, 0, MAX_CREDITS, 'daily cap');
    if (sellerDailyCap !== undefined) integer(sellerDailyCap, 0, MAX_CREDITS, 'seller daily cap');
    this.dailyCap = dailyCap;
    this.sellerDailyCap = sellerDailyCap;
    this.#now = now;
    this.#db = new DatabaseSync(filename);
    // A row is 'reserved' at the job's full cap until its verified receipt settles it at the charged amount.
    // A reservation left by a crash or a failed paid job stays counted: the seller may still be paid for it.
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS spends (
        job_id TEXT PRIMARY KEY, day TEXT NOT NULL, seller TEXT NOT NULL, amount INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved', 'spent'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS spends_day ON spends (day, seller);
    `);
  }
  close() { this.#db.close(); }
  today() { return utcDay(this.#now()); }
  spentToday(seller) {
    const day = utcDay(this.#now());
    const total = this.#db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM spends WHERE day = ?').get(day).n;
    const own = seller === undefined ? 0 : this.#db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM spends WHERE day = ? AND seller = ?').get(day, seller).n;
    return { total, seller: own };
  }
  // Credits this buyer may still commit to one seller today.
  room(seller) {
    const spent = this.spentToday(seller);
    return Math.max(0, Math.min(
      this.dailyCap === undefined ? MAX_CREDITS : this.dailyCap - spent.total,
      this.sellerDailyCap === undefined ? MAX_CREDITS : this.sellerDailyCap - spent.seller));
  }
  // Checks the room and reserves in one write transaction, so parallel buyers on one journal cannot overshoot.
  reserve(jobId, seller, amount) {
    integer(amount, 0, MAX_CREDITS, 'reserved amount');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      insist(amount <= this.room(seller), 'daily spend cap reached');
      this.#db.prepare("INSERT INTO spends (job_id, day, seller, amount, state) VALUES (?, ?, ?, ?, 'reserved')")
        .run(jobId, utcDay(this.#now()), seller, amount);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
  settle(jobId, charged) {
    integer(charged, 0, MAX_CREDITS, 'charged amount');
    this.#db.prepare("UPDATE spends SET amount = ?, state = 'spent' WHERE job_id = ? AND state = 'reserved'").run(charged, jobId);
  }
  release(jobId) { this.#db.prepare("DELETE FROM spends WHERE job_id = ? AND state = 'reserved'").run(jobId); }
}
