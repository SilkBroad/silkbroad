import { openSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buy } from './buyer.mjs';
import { digest, envelopeID, insist, integer, keys, MAX_CREDITS } from './protocol.mjs';

export const MAX_HISTORY_ATTEMPTS = 64;
const MAX_STATE_BYTES = 8192;

function checkState(state) {
  keys(state, 'version', 'attempts', 'completed', 'confirmedSimulatedSpend', 'receiptDigests', 'inFlight');
  insist(state.version === 1, 'unsupported agent history version');
  integer(state.attempts, 0, MAX_HISTORY_ATTEMPTS, 'history attempts');
  integer(state.completed, 0, state.attempts, 'history completed count');
  integer(state.confirmedSimulatedSpend, 0, state.completed * MAX_CREDITS, 'history simulated spend');
  insist(Array.isArray(state.receiptDigests) && state.receiptDigests.length === state.completed,
    'invalid history receipt count');
  for (const value of state.receiptDigests) digest(value, 'history receipt digest');
  insist(new Set(state.receiptDigests).size === state.receiptDigests.length, 'duplicate history receipt digest');
  if (state.inFlight !== null) {
    keys(state.inFlight, 'cap');
    integer(state.inFlight.cap, 0, MAX_CREDITS, 'history uncertain cap');
  }
  insist(state.attempts === state.completed + (state.inFlight === null ? 0 : 1), 'inconsistent agent history');
}

export class HistoryBlocked extends Error {}

// Optional local simulation audit. No work queue, recovery submission or settlement.
export class AgentHistory {
  #db;
  #closed = false;

  constructor(filename, { create = false } = {}) {
    insist(typeof filename === 'string' && filename.length > 0, 'history requires a local filename');
    insist(typeof create === 'boolean', 'history create must be boolean');
    const path = resolve(filename);
    // Explicit creation prevents a missing history from silently becoming a fresh one.
    closeSync(openSync(path, create ? 'wx' : 'r+', 0o600));
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL;');
      if (create) {
        this.#db.exec(`CREATE TABLE agent_audit (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          state TEXT NOT NULL CHECK(length(state) <= 8192)
        ) STRICT;`);
        this.#db.prepare('INSERT INTO agent_audit VALUES (1, ?)').run(JSON.stringify({
          version: 1, attempts: 0, completed: 0, confirmedSimulatedSpend: 0, receiptDigests: [], inFlight: null,
        }));
      }
      this.#read();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (!this.#closed) { this.#db.close(); this.#closed = true; }
  }

  #read() {
    const row = this.#db.prepare('SELECT state FROM agent_audit WHERE id = 1').get();
    insist(row && Buffer.byteLength(row.state) <= MAX_STATE_BYTES, 'invalid agent history state');
    const state = JSON.parse(row.state);
    checkState(state);
    return state;
  }

  #change(update) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.#read();
      update(state);
      checkState(state);
      const text = JSON.stringify(state);
      insist(Buffer.byteLength(text) <= MAX_STATE_BYTES, 'agent history is too large');
      this.#db.prepare('UPDATE agent_audit SET state = ? WHERE id = 1').run(text);
      this.#db.exec('COMMIT');
      return state;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  summary() {
    const state = this.#read();
    return {
      mode: 'local-simulation-only',
      status: state.inFlight !== null ? 'unknown-completion' :
        state.attempts === MAX_HISTORY_ATTEMPTS ? 'history-full' : 'idle',
      attempts: state.attempts, completed: state.completed,
      confirmedSimulatedSpend: state.confirmedSimulatedSpend,
      uncertainJobs: state.inFlight === null ? 0 : 1,
      uncertainCap: state.inFlight?.cap ?? 0,
      receiptDigests: state.receiptDigests,
    };
  }

  async buy(options) {
    const cap = integer(options.cap, 0, MAX_CREDITS, 'history job cap');
    const started = this.#change(state => {
      if (state.inFlight !== null) throw new HistoryBlocked('history has unknown completion; refusing another purchase');
      insist(state.attempts < MAX_HISTORY_ATTEMPTS, 'agent history is full; refusing another purchase');
      state.attempts++;
      state.inFlight = { cap };
    }).attempts;

    // The marker is committed before this call. Every thrown error leaves it
    // intact; neither this process nor a restarted one automatically retries.
    const result = await buy(options);
    // buy() has verified the pinned seller, stream binding and terminal receipt.
    const charge = integer(result.receipt.body.simulatedCharged, 0, cap, 'verified simulated charge');
    const receiptDigest = envelopeID(result.receipt);
    this.#change(state => {
      insist(state.inFlight !== null && state.attempts === started && state.inFlight.cap === cap,
        'agent history attempt changed');
      insist(!state.receiptDigests.includes(receiptDigest), 'receipt already recorded');
      state.completed++;
      state.confirmedSimulatedSpend += charge;
      state.receiptDigests.push(receiptDigest);
      state.inFlight = null;
    });
    return result;
  }
}
