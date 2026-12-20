import { buy, NoEligibleOffer } from './buyer.mjs';
import { validatePrompt } from './inference.mjs';
import { serviceTarget } from './services.mjs';
import { insist, integer, MAX_CREDITS } from './protocol.mjs';

export const MAX_BATCH_JOBS = 16;
export const MAX_BATCH_INPUT = 52_000; // Includes JSON encoding overhead, not just prompt bytes.

export async function runBatch({
  prompts, budget, jobCap, node, peers, key, service, model, visible, nodeCertificate, onEvent = () => {},
}, submit = buy) {
  insist(Array.isArray(prompts) && prompts.length >= 1 && prompts.length <= MAX_BATCH_JOBS,
    'expected an array of 1–16 prompts');
  for (const prompt of prompts) validatePrompt({ prompt });
  integer(budget, 0, MAX_CREDITS, 'batch budget');
  integer(jobCap, 0, MAX_CREDITS, 'per-job cap');
  serviceTarget(service, model);

  let spent = 0;
  let completed = 0;
  function summary(status, held = 0) {
    return {
      type: 'batch-summary', status, completed, requested: prompts.length,
      confirmedSimulatedSpend: spent, uncertainCap: held, available: budget - spent - held,
    };
  }
  for (const [index, prompt] of prompts.entries()) {
    if (spent === budget) return summary('budget-exhausted');
    const cap = Math.min(budget - spent, jobCap);
    let result;
    try {
      result = await submit({
        node, peers, key, service, model, visible, nodeCertificate, cap, prompt,
        onChunk: envelope => onEvent({ type: 'chunk', index, envelope }),
      });
      integer(result.receipt.body.simulatedCharged, 0, cap, 'verified simulated charge');
    } catch (error) {
      if (error instanceof NoEligibleOffer) return summary('no-eligible-offer');
      // Don't retry or use the unresolved cap for later jobs. The receipt may have been lost.
      return summary('unconfirmed-job', cap);
    }
    spent += result.receipt.body.simulatedCharged;
    completed++;
    onEvent({ type: 'receipt', index, envelope: result.receipt, ...(result.route ? { route: result.route } : {}) });
  }
  return summary('completed');
}
