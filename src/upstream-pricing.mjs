// SPDX-License-Identifier: Apache-2.0
// Seller-side pricing for `serve --upstream-cost IN,OUT --margin PCT` (docs/SUPPLY.md). The upstream calls
// themselves run in @silkbroad/connector-openai-upstream (SilkBroad/connectors, #246).
import { MAX_PROMPT } from './inference.mjs';
import { outputTokens } from './limits.mjs';
import { MAX_CREDITS, insist } from './protocol.mjs';

const MAX_TOKENS = 128;

// Upstream rates are atoms (test-token base units, 1e-6 dollar) per million tokens,
// e.g. "$0.10 in / $0.40 out per 1M tokens" is 100000,400000. The protocol charges a
// fixed price per job, so the offer covers the worst-case job: a prompt can't exceed
// MAX_PROMPT tokens (one byte at least per token) plus chat-template overhead, and the
// reply is capped at MAX_TOKENS.
const TEMPLATE_TOKENS = 32;
export const worstCase = (maxPrompt = MAX_PROMPT, maxOutput) =>
  ({ promptTokens: maxPrompt + TEMPLATE_TOKENS, completionTokens: maxOutput === undefined ? MAX_TOKENS : outputTokens(maxOutput) });
export const WORST_CASE = worstCase();

export function parseRates(value) {
  const match = typeof value === 'string' && /^(0|[1-9][0-9]{0,9}),(0|[1-9][0-9]{0,9})$/.exec(value);
  insist(match, 'upstream cost must be IN,OUT atoms per million tokens');
  return { input: Number(match[1]), output: Number(match[2]) };
}

export function parseMargin(value) {
  insist(typeof value === 'string' && /^(0|[1-9][0-9]{0,3})(\.[0-9]{1,2})?$/.test(value), 'margin must be a percentage like 20 or 2.5');
  return Number(value);
}

// Upstream cost of a job in atoms, rounded up.
export function usageCost(rates, { promptTokens, completionTokens }) {
  return Math.ceil((promptTokens * rates.input + completionTokens * rates.output) / 1e6);
}

// Offer price: worst-case upstream cost plus margin, rounded up to a whole atom.
// A larger per-offer prompt limit (--max-prompt-bytes) raises the worst case, and so the price.
export function offerPrice(rates, margin, maxPrompt = MAX_PROMPT, maxOutput) {
  const price = Math.ceil(usageCost(rates, worstCase(maxPrompt, maxOutput)) * (10000 + Math.round(margin * 100)) / 10000);
  insist(price >= 1 && price <= MAX_CREDITS, 'upstream cost plus margin gives an offer outside 1..' + MAX_CREDITS + ' atoms');
  return price;
}
