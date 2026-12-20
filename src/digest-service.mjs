import { keys, sha256, string } from './protocol.mjs';

export const MAX_TEXT = 512;
export const DIGEST_SERVICE = 'text/sha256-v1';

function validate(input) {
  keys(input, 'text');
  string(input.text, 1, MAX_TEXT, 'text (1–512 UTF-8 bytes)');
}
export const digestService = Object.freeze({
  id: DIGEST_SERVICE,
  details: Object.freeze({ algorithm: 'sha256', encoding: 'utf8-hex' }),
  validate,
  async *stream(input, signal) {
    validate(input);
    signal.throwIfAborted();
    yield sha256(Buffer.from(input.text, 'utf8'));
  },
});
