import { setTimeout as sleep } from 'node:timers/promises';
import { insist, keys, string } from './protocol.mjs';

export const MAX_PROMPT = 512;
export const MAX_OUTPUT = 4096;
export const MAX_OUTPUT_FRAMES = 256;
export const MAX_CHUNK = 256;
export const RESALE_SERVICE = 'inference/mock-resale-v1';
export const LLAMA_SERVICE = 'inference/llama-local-v1';
export const OLLAMA_SERVICE = 'inference/ollama-v1';

export function validatePrompt(input) {
  keys(input, 'prompt');
  string(input.prompt, 1, MAX_PROMPT, 'prompt (1–512 UTF-8 bytes)');
}
export function validateOllamaModel(model) {
  insist(typeof model === 'string' &&
    /^[a-z0-9][a-z0-9._-]{0,47}:[a-z0-9][a-z0-9._-]{0,30}$/i.test(model) &&
    !/(^|[.:_-])cloud($|[.:_-])/i.test(model) && !/:local$/i.test(model), 'expected a local Ollama model with an explicit tag');
  return model;
}
export function inferenceTarget(service = mock.id, model) {
  if (service === RESALE_SERVICE) {
    insist(model === undefined || model === 'mock-echo', 'unknown resale model');
    return { service, model: 'mock-echo', execution: 'mock-resale', promptForwarding: 'pinned-local-upstream' };
  }
  if (service === LLAMA_SERVICE) {
    insist(typeof model === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(model), 'expected explicit local llama.cpp model alias');
    return { service, model, execution: 'llama-cpp-loopback' };
  }
  if (service === OLLAMA_SERVICE) {
    return { service, model: validateOllamaModel(model), execution: 'ollama-loopback' };
  }
  insist(service === mock.id && (model === undefined || model === mock.details.model), 'unknown inference service/model');
  return { service, ...mock.details };
}

export const mock = {
  id: 'inference/mock-v1',
  details: { model: 'mock-echo', execution: 'mock' },
  validate: validatePrompt,
  async *stream(input, signal) {
    const chars = [...('mock: ' + input.prompt)];
    for (let i = 0; i < chars.length; i += 8) {
      await sleep(15, undefined, { signal });
      yield chars.slice(i, i + 8).join('');
    }
  },
};
