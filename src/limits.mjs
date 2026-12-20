// SPDX-License-Identifier: Apache-2.0
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_CHUNK, MAX_OUTPUT, MAX_OUTPUT_FRAMES, MAX_PROMPT, mock } from './inference.mjs';
import { MAX_INPUT, integer, keys, string } from './protocol.mjs';

// Per-offer prompt limit (#63). An offer may state details.maxPromptBytes, up to this
// protocol ceiling (the 1 MB job input minus the {"prompt":""} wrapper). Offers that
// state none keep the default MAX_PROMPT (512 bytes), which src/inference.mjs pins.
export const MAX_PROMPT_CEILING = MAX_INPUT - 16;

export function promptLimit(details) {
  const value = details?.maxPromptBytes;
  return value === undefined ? MAX_PROMPT : integer(value, 1, MAX_PROMPT_CEILING, 'offer maxPromptBytes');
}

export function validatePromptUpTo(input, limit) {
  keys(input, 'prompt');
  string(input.prompt, 1, limit, `prompt (1-${limit} UTF-8 bytes)`);
}

// The details an adapter adds to its offer for a prompt limit; none for the default.
export function promptLimitDetails(maxPrompt) {
  if (maxPrompt === undefined || maxPrompt === MAX_PROMPT) return {};
  return { maxPromptBytes: integer(maxPrompt, 1, MAX_PROMPT_CEILING, 'max prompt bytes') };
}

// Per-offer output limit (#63). An offer may state details.maxOutputBytes, up to what a
// stream can carry: MAX_OUTPUT_FRAMES signed chunks of MAX_CHUNK bytes (64 KiB). Offers that
// state none keep the default MAX_OUTPUT (4 KB). Seller and buyer both enforce the offer's limit.
export const MAX_OUTPUT_CEILING = MAX_OUTPUT_FRAMES * MAX_CHUNK;

export function outputLimit(details) {
  const value = details?.maxOutputBytes;
  return value === undefined ? MAX_OUTPUT : integer(value, 1, MAX_OUTPUT_CEILING, 'offer maxOutputBytes');
}

export function outputLimitDetails(maxOutput) {
  if (maxOutput === undefined || maxOutput === MAX_OUTPUT) return {};
  return { maxOutputBytes: integer(maxOutput, 1, MAX_OUTPUT_CEILING, 'max output bytes') };
}

// Upstream max_tokens for an output limit: the default 4 KB allows 128 tokens (32 bytes each),
// and a larger limit scales at the same rate, so 64 KiB allows 2048 tokens.
export const BYTES_PER_TOKEN = 32;
export const outputTokens = maxOutput => Math.max(1, Math.floor((maxOutput ?? MAX_OUTPUT) / BYTES_PER_TOKEN));

// The mock model with larger limits. It echoes the prompt size and head, so the reply stays
// far below the output cap however long the prompt is. With a stated output limit, it also
// echoes the prompt itself, cut to fit that limit, so long outputs can be tested end to end.
export function mockUpTo(maxPrompt, maxOutput) {
  const limit = promptLimit(promptLimitDetails(maxPrompt));
  const outLimit = outputLimit(outputLimitDetails(maxOutput));
  const validate = input => validatePromptUpTo(input, limit);
  return {
    id: mock.id,
    details: { ...mock.details, ...promptLimitDetails(maxPrompt), ...outputLimitDetails(maxOutput) },
    validate,
    async *stream(input, signal) {
      validate(input);
      const chars = [...input.prompt];
      const head = chars.slice(0, 32).join('');
      await sleep(15, undefined, { signal });
      const first = `mock: ${Buffer.byteLength(input.prompt)} bytes: ${head}`;
      yield first;
      if (outLimit === MAX_OUTPUT) return;
      let room = outLimit - Buffer.byteLength(first) - 1, piece = '\n';
      for (const char of chars) {
        const size = Buffer.byteLength(char);
        if (size > room) break;
        if (Buffer.byteLength(piece) + size > MAX_CHUNK) { yield piece; piece = ''; }
        piece += char; room -= size;
      }
      if (room >= 0) yield piece;
    },
  };
}
