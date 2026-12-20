import { closeSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { digest, insist, integer, keys, MAX_CREDITS } from '../src/protocol.mjs';

// This standalone process emits only its fixed JSON contract, including on
// runtimes that warn about node:sqlite. Never render warning/error stacks.
process.removeAllListeners('warning');

const MAX_ATTEMPTS = 64; // Version 1 AgentHistory format; no automatic migration.
const MAX_STATE_BYTES = 8192;
const base = { version: 1, mode: 'local-simulation-only' };
const outcome = (status, code, counters = {}) => ({ code, value: { ...base, status, ...counters } });

function checkedState(text) {
  insist(typeof text === 'string' && Buffer.byteLength(text) <= MAX_STATE_BYTES, 'invalid state');
  const state = JSON.parse(text);
  keys(state, 'version', 'attempts', 'completed', 'confirmedSimulatedSpend', 'receiptDigests', 'inFlight');
  insist(state.version === 1, 'unsupported version');
  integer(state.attempts, 0, MAX_ATTEMPTS, 'attempts');
  integer(state.completed, 0, state.attempts, 'completed');
  integer(state.confirmedSimulatedSpend, 0, state.completed * MAX_CREDITS, 'simulated spend');
  insist(Array.isArray(state.receiptDigests) && state.receiptDigests.length === state.completed, 'invalid receipts');
  for (const value of state.receiptDigests) digest(value, 'receipt digest');
  insist(new Set(state.receiptDigests).size === state.receiptDigests.length, 'duplicate receipt');
  if (state.inFlight !== null) {
    keys(state.inFlight, 'cap');
    integer(state.inFlight.cap, 0, MAX_CREDITS, 'uncertain cap');
  }
  insist(state.attempts === state.completed + (state.inFlight === null ? 0 : 1), 'inconsistent state');
  return state;
}

async function inspect(filename) {
  let db;
  let phase = 'filesystem';
  try {
    const path = resolve(filename);
    if (!statSync(path).isFile()) return outcome('unavailable', 5);
    // Do not recover a rollback journal or open WAL shared-memory sidecars.
    for (const suffix of ['-journal', '-wal', '-shm']) {
      try { lstatSync(path + suffix); return outcome('unavailable', 5); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const header = Buffer.alloc(24);
    const fd = openSync(path, 'r');
    let size;
    try { size = readSync(fd, header, 0, header.length, 0); }
    finally { closeSync(fd); }
    if (size !== header.length || !header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) {
      return outcome('corrupt', 4);
    }
    if (header[18] === 2 || header[19] === 2) return outcome('unavailable', 5);
    if (header[18] !== 1 || header[19] !== 1) return outcome('corrupt', 4);

    phase = 'database';
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 250;');
    const check = db.prepare('PRAGMA quick_check(1)').get();
    insist(check && Object.values(check).length === 1 && Object.values(check)[0] === 'ok', 'corrupt database');
    const row = db.prepare('SELECT state FROM agent_audit WHERE id = 1').get();
    insist(row, 'missing state');
    const state = checkedState(row.state);
    phase = 'close';
    db.close();
    db = undefined;
    const pending = state.inFlight !== null;
    const status = pending ? 'unknown-completion' : state.attempts === MAX_ATTEMPTS ? 'history-full' : 'ready';
    return outcome(status, pending ? 2 : status === 'history-full' ? 6 : 0, {
      attempts: state.attempts, completed: state.completed,
      confirmedSimulatedSpend: state.confirmedSimulatedSpend,
      uncertainJobs: pending ? 1 : 0, uncertainCap: state.inFlight?.cap ?? 0,
    });
  } catch (error) {
    if (error.code === 'ENOENT') return outcome('missing', 3);
    // SQLite extended result codes retain the primary code in the low byte.
    const sqliteCode = Number.isInteger(error.errcode) ? error.errcode & 255 : null;
    if (phase !== 'database' || [3, 5, 6, 8, 10, 14, 23].includes(sqliteCode)) {
      return outcome('unavailable', 5);
    }
    return outcome('corrupt', 4);
  } finally {
    if (db) { try { db.close(); } catch { /* no raw errors or paths in output */ } }
  }
}

const args = process.argv.slice(2);
let result;
if (args.length !== 2 || args[0] !== '--history' || !args[1] || args[1].includes('\0')) {
  result = outcome('invalid-arguments', 64);
} else {
  result = await inspect(args[1]);
}
process.exitCode = result.code;
process.stdout.on('error', () => { process.exitCode = 5; });
process.stdout.write(JSON.stringify(result.value) + '\n');
