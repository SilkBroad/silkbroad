import { inferenceTarget, RESALE_SERVICE } from './inference.mjs';
import { insist } from './protocol.mjs';

// One prompt in, text out, from the chat model the seller names. The listing says
// what the buyer gets, not where the seller gets it (own hardware, another seller,
// a third-party API): how a seller sources supply is its own business.
export const PROMPT_SERVICE = 'inference/prompt-v1';

// Every prompt service a buyer can select. There is no separate resale service:
// src/inference.mjs still exports the retired RESALE_SERVICE name only because a
// frozen lab fixture pins that file's bytes, so it is refused here.
export function serviceTarget(service, model) {
  if (service === PROMPT_SERVICE) {
    insist(typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/.test(model), 'expected an explicit model name');
    return { service, model };
  }
  insist(service !== RESALE_SERVICE, 'unknown inference service/model');
  return inferenceTarget(service, model);
}
