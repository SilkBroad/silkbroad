// SPDX-License-Identifier: Apache-2.0
// Generic seller-side metering (#100). The core carries signed terms and signed usage and never
// names a service type: a connector (or the node, for bytes and seconds) counts, the seller signs
// the count into its receipt, and the charge is price x quantity, never above the buyer's signed cap.
// Nothing here proves a count: buyers bound exposure with caps and prepaid credit, and answer
// overcounting with signed reports and paid reviews.
import { insist, integer, keys, MAX_CREDITS } from './protocol.mjs';

// Legacy fixed-price terms: one price per job, receipt carries no usage.
export const JOB_UNIT = 'simulated-credit/job';
// Metered terms: { unit: METER_UNIT, per, price }.
export const METER_UNIT = 'simulated-credit';
// What a price is per: a whole job, a second of service, a subscription period (#105), or a named unit the seller counts.
const PER = /^(?:job|second|period|unit:[a-z][a-z0-9-]{0,31})$/;
export const MAX_QUANTITY = 1e15;

// Sessions (#104): a per-second offer may state details.step, the seconds between signed interim
// usage frames, so a buyer sees what it owes while a long session runs.
export const MIN_STEP = 1;
export const MAX_STEP = 600;
export function checkStep(step) { return integer(step, MIN_STEP, MAX_STEP, 'session step seconds'); }

export function checkPer(per) {
  insist(typeof per === 'string' && PER.test(per), 'invalid metering unit (job, second, period or unit:NAME)');
  return per;
}

// Validates listing terms; returns { per, metered }. Offers carry `price`, bids `indicativeMax`.
export function checkTerms(terms, side) {
  const amount = side === 'offer' ? 'price' : 'indicativeMax';
  if (terms?.unit === JOB_UNIT) {
    keys(terms, 'unit', amount);
    integer(terms[amount], 0, MAX_CREDITS, side === 'offer' ? 'price' : 'indicative maximum');
    return { per: 'job', metered: false };
  }
  keys(terms, 'unit', 'per', amount);
  insist(terms.unit === METER_UNIT, 'invalid ' + side + ' unit');
  checkPer(terms.per);
  integer(terms[amount], 0, MAX_CREDITS, side === 'offer' ? 'price' : 'indicative maximum');
  return { per: terms.per, metered: true };
}

export function offerTerms(price, per) {
  return per === undefined ? { unit: JOB_UNIT, price } : { unit: METER_UNIT, per: checkPer(per), price };
}
export function bidTerms(indicativeMax, per) {
  return per === undefined ? { unit: JOB_UNIT, indicativeMax } : { unit: METER_UNIT, per: checkPer(per), indicativeMax };
}
export function isMetered(terms) { return terms?.unit === METER_UNIT; }

// The receipt fields a receipt body may carry: legacy receipts have no usage.
export function receiptKeys(body) {
  const base = ['requestHash', 'seq', 'outputHash', 'simulatedCharged', 'settlement'];
  return Object.hasOwn(body ?? {}, 'usage') ? [...base, 'usage'] : base;
}
export function checkUsageShape(usage) {
  keys(usage, 'per', 'quantity');
  checkPer(usage.per);
  integer(usage.quantity, 0, MAX_QUANTITY, 'usage quantity');
  return usage;
}

// A buyer's check that a receipt charges what the offer's terms and the job's cap allow.
export function checkCharge(receipt, offerTerms, cap) {
  integer(receipt.simulatedCharged, 0, cap, 'simulated charge');
  if (!isMetered(offerTerms)) {
    insist(!Object.hasOwn(receipt, 'usage'), 'unexpected usage on a fixed-price receipt');
    insist(receipt.simulatedCharged === offerTerms.price, 'charge does not match offer');
    return { per: 'job', quantity: 1 };
  }
  const usage = checkUsageShape(receipt.usage);
  insist(usage.per === offerTerms.per, 'usage unit does not match offer');
  const expected = offerTerms.price * usage.quantity;
  insist(Number.isSafeInteger(expected) && receipt.simulatedCharged === expected, 'charge is not price x quantity');
  return usage;
}

// A buyer's check of one interim usage frame: next step, same unit, charge = price x quantity within the
// cap, quantity never going back. Returns the frame's usage.
export function checkInterim(frame, offerTerms, cap, previous) {
  keys(frame, 'requestHash', 'step', 'usage', 'simulatedCharged');
  insist(isMetered(offerTerms), 'usage frame on a fixed-price job');
  integer(frame.step, 1, MAX_QUANTITY, 'usage step');
  insist(frame.step === (previous?.step ?? 0) + 1, 'wrong usage step');
  const usage = checkCharge(frame, offerTerms, cap);
  insist(usage.quantity >= (previous?.quantity ?? 0), 'usage went backwards');
  return usage;
}

// Seller side: one meter per job. add(n) counts units; once the next units would cost more than the
// buyer's cap, the meter stops at the last affordable quantity and `capped` turns true, so the node
// ends the job with a receipt for what was paid for ("service stops when payment stops").
export class Meter {
  #quantity = 0;
  #capped = false;
  constructor({ per, price, cap }) {
    this.per = checkPer(per);
    this.price = integer(price, 0, MAX_CREDITS, 'metered price');
    this.cap = integer(cap, 0, MAX_CREDITS, 'metered cap');
    this.max = price === 0 ? MAX_QUANTITY : Math.floor(cap / price);
  }
  get quantity() { return this.#quantity; }
  get capped() { return this.#capped; }
  get charge() { return this.price * this.#quantity; }
  // Whether n more units still fit under the cap (without counting them).
  fits(n) { return this.#quantity + n <= this.max; }
  add(n = 1) {
    integer(n, 0, MAX_QUANTITY, 'metered amount');
    if (this.#quantity + n > this.max) {
      this.#quantity = this.max;
      this.#capped = true;
      return false;
    }
    this.#quantity += n;
    return true;
  }
  // Counts to an absolute total (e.g. elapsed seconds); never decreases.
  reach(total) {
    integer(total, 0, MAX_QUANTITY, 'metered total');
    return total > this.#quantity ? this.add(total - this.#quantity) : true;
  }
  usage() { return { per: this.per, quantity: this.#quantity }; }
}
