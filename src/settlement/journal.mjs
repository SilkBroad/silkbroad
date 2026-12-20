import { DatabaseSync } from 'node:sqlite';
import { digest, envelopeID, insist, integer, keys, MAX_CREDITS } from '../protocol.mjs';
import { checkReceipt } from '../verification.mjs';
import { assessClaim, atoms, channelObservation } from './policy.mjs';

// Local mock-policy journal. This class does not contain an EVM signer or submit transactions.
export class SettlementJournal {
  constructor(filename) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS lab_channel_bindings (
        channel TEXT PRIMARY KEY, budget TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS channel_limits (
        channel TEXT PRIMARY KEY, cumulative TEXT NOT NULL, budget TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS approvals (
        request_hash TEXT PRIMARY KEY, receipt TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL, max TEXT NOT NULL, quote TEXT NOT NULL
      ) STRICT;
    `);
  }
  close() { this.db.close(); }

  bindLabChannel(data) {
    keys(data, 'channelId', 'totalBudgetAtoms', 'assertFreshChannel', 'observed', 'now');
    const { channelId, totalBudgetAtoms, assertFreshChannel, observed, now } = data;
    // Caller assertion only: zero on-chain claims cannot prove there are no off-chain vouchers.
    insist(assertFreshChannel === true, 'explicit fresh-channel lab assertion required; not proof of no outstanding vouchers');
    const budget = atoms(totalBudgetAtoms);
    insist(budget > 0n, 'lab channel budget must be positive');
    const view = channelObservation(observed, channelId, now, 15);
    insist(!view.stale, 'refresh the local chain observation');
    insist(view.deadline === null, 'do not bind a channel during a withdrawal');
    insist(view.claimed === 0n, 'cannot bind a previously claimed channel');
    insist(budget <= view.balance, 'lab channel budget exceeds observed escrow');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      insist(!this.db.prepare('SELECT 1 FROM lab_channel_bindings WHERE channel = ?').get(channelId),
        'channel already bound; lab binding is one-time');
      // Never silently migrate old history or reset a cumulative ceiling.
      const history = this.db.prepare('SELECT 1 FROM channel_limits WHERE channel = ?').get(channelId) ||
        this.db.prepare('SELECT 1 FROM approvals WHERE channel = ?').get(channelId);
      insist(!history, 'existing channel history without binding; reconcile the original journal');
      this.db.prepare('INSERT INTO lab_channel_bindings VALUES (?, ?)').run(channelId, budget.toString());
      this.db.prepare('INSERT INTO channel_limits VALUES (?, ?, ?)').run(channelId, '0', budget.toString());
      this.db.exec('COMMIT');
      return { channelId, totalBudgetAtoms: budget.toString(), binding: 'lab-assertion-only' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  approve({ quote, receipt, observed, now, maxAge = 15, safety = 60 }) {
    keys(quote, 'channelId', 'seller', 'requestHash', 'expectedCredits', 'amountAtoms', 'totalBudgetAtoms');
    digest(quote.requestHash, 'approved request hash');
    integer(quote.expectedCredits, 1, MAX_CREDITS, 'approved mock credits');
    const amount = atoms(quote.amountAtoms), budget = atoms(quote.totalBudgetAtoms);
    insist(amount > 0n && amount <= budget, 'price exceeds approved budget');
    const body = checkReceipt(receipt, quote.seller);
    insist(body.requestHash === quote.requestHash && body.simulatedCharged === quote.expectedCredits,
      'receipt does not match approved job or price');
    const rid = envelopeID(receipt);
    const view = channelObservation(observed, quote.channelId, now, maxAge);
    const quoteId = envelopeID(quote);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db.prepare(`
        SELECT l.cumulative, l.budget, b.budget AS bound_budget FROM channel_limits l
        JOIN lab_channel_bindings b ON b.channel = l.channel WHERE l.channel = ?
      `).get(quote.channelId);
      insist(previous, 'uninitialized channel; explicit fresh lab binding required');
      insist(atoms(previous.budget) === budget && atoms(previous.bound_budget) === budget,
        'different budget for the bound channel');
      const stored = this.db.prepare('SELECT receipt, channel, max, quote FROM approvals WHERE request_hash = ?')
        .get(quote.requestHash);
      if (stored) {
        insist(stored.receipt === rid && stored.quote === quoteId && stored.channel === quote.channelId,
          'request already bound to a different receipt, quote or channel');
        this.db.exec('COMMIT');
        // A replay only reports the previously reserved limit; it authorizes no new cumulative delta.
        return { channelId: quote.channelId, receiptId: rid, maxClaimableAmount: stored.max, replay: true };
      }
      insist(!view.stale, 'refresh the local chain observation');
      insist(view.deadline === null, 'do not approve new purchases during a withdrawal');
      const prior = atoms(previous.cumulative);
      insist(view.claimed <= prior, 'observed claim exceeds durable authorization; reconcile before proceeding');
      const max = prior + amount;
      insist(max <= budget && max <= view.balance, 'cumulative cap exceeds budget or escrow');
      const maxText = max.toString();
      insist(assessClaim({
        channelId: quote.channelId, voucherCeiling: maxText, observed, now, maxAge, safety,
      }).action === 'claim-now', 'channel not safe for a new approval');
      this.db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?)')
        .run(quote.requestHash, rid, quote.channelId, maxText, quoteId);
      this.db.prepare('UPDATE channel_limits SET cumulative = ? WHERE channel = ?')
        .run(maxText, quote.channelId);
      this.db.exec('COMMIT');
      return { channelId: quote.channelId, receiptId: rid, maxClaimableAmount: maxText, replay: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
