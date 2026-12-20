import { randomBytes } from 'node:crypto';
import { clock, encode, insist, integer, keys, sha256 } from '../../src/protocol.mjs';
import { exchange, readBytes } from '../../src/transport.mjs';

export const SERVICE = 'inference/chat-v1';
export const LIMITS = Object.freeze({ messages: 8, messageBytes: 3000, messagesBytes: 4500,
  framedBytes: 5000, inputBytes: 6500, maxTokens: 128, rawOutputBytes: 2048,
  outputBytes: 3500, responseBytes: 128 * 1024, nativeTimeoutMs: 20_000, buyerTimeoutMs: 25_000 });
export function modelMetadata(value) {
  keys(value, 'id', 'revision', 'weightsSha256', 'quantization', 'template');
  insist(typeof value.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/.test(value.id), 'invalid_model_id');
  insist(typeof value.revision === 'string' && /^[a-f0-9]{40}$/.test(value.revision), 'exact_model_revision_required');
  insist(typeof value.weightsSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.weightsSha256), 'weights_pin_required');
  insist(typeof value.quantization === 'string' && /^[A-Z0-9_]{2,16}$/.test(value.quantization) && value.template === 'chatml', 'unsupported_model_format');
  return Object.freeze({ ...value });
}
export function frameMessages(messages) {
  return messages.map(m => '<|im_start|>' + m.role + '\n' + m.content + '<|im_end|>\n').join('') + '<|im_start|>assistant\n';
}
export function validateChat(input, modelId) {
  keys(input, 'model', 'messages', 'maxTokens');
  insist(input.model === modelId, 'wrong_model'); integer(input.maxTokens, 1, LIMITS.maxTokens, 'maxTokens');
  insist(Array.isArray(input.messages) && input.messages.length >= 1 && input.messages.length <= LIMITS.messages, 'unsupported_messages');
  let total = 0, next = 'user';
  input.messages.forEach((m, i) => {
    keys(m, 'role', 'content');
    insist(typeof m.content === 'string' && m.content.isWellFormed() && Buffer.byteLength(m.content) >= 1 && Buffer.byteLength(m.content) <= LIMITS.messageBytes && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(m.content) && !m.content.includes('<|'), 'unsupported_message_content');
    total += Buffer.byteLength(m.content);
    if (i === 0 && m.role === 'system') return;
    insist(m.role === next, 'unsupported_role_order'); next = next === 'user' ? 'assistant' : 'user';
  });
  insist(input.messages.at(-1).role === 'user' && total <= LIMITS.messagesBytes && Buffer.byteLength(frameMessages(input.messages)) <= LIMITS.framedBytes && encode(input).length <= LIMITS.inputBytes, 'oversized_or_incomplete_conversation');
}
export function wrapCompletion(native, modelId, maxTokens) {
  insist(native && native.model === modelId && native.truncated === false && typeof native.content === 'string' && native.content.isWellFormed() && Buffer.byteLength(native.content) <= LIMITS.rawOutputBytes, 'invalid_native_completion');
  const p = integer(native.tokens_evaluated, 1, LIMITS.framedBytes + 32, 'native prompt usage');
  const c = integer(native.tokens_predicted, 0, maxTokens, 'native completion usage');
  insist(['eos', 'word', 'limit'].includes(native.stop_type), 'unknown_native_finish_reason');
  return { id: 'chatcmpl-' + randomBytes(12).toString('hex'), object: 'chat.completion', created: clock(), model: modelId,
    choices: [{ index: 0, message: { role: 'assistant', content: native.content }, finish_reason: native.stop_type === 'limit' ? 'length' : 'stop' }],
    usage: { prompt_tokens: p, completion_tokens: c, total_tokens: p + c } };
}
export function createChatAdapter({ model, port, capacityGroup = 'operator-configured', sharedDaemon = true, onEvent = () => {} }) {
  model = modelMetadata(model); integer(port, 1, 65535, 'daemon port');
  insist(typeof capacityGroup === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(capacityGroup) && typeof sharedDaemon === 'boolean' && typeof onEvent === 'function', 'invalid_adapter_configuration');
  // Metrics must never become a source of prompt/output disclosure or lock leakage.
  const emit = e => { try { onEvent(e); } catch {} };
  let active = false, ordinal = 0;
  return { id: SERVICE, details: { model: model.id, modelRevision: model.revision, weightsSha256: model.weightsSha256,
    quantization: model.quantization, execution: 'llama-cpp-loopback', interface: 'silkbroad-chat-completions/v1', chatTemplate: model.template,
    streaming: false, maxTokens: LIMITS.maxTokens, maxMessages: LIMITS.messages, maxMessagesBytes: LIMITS.messagesBytes,
    maxConcurrentJobs: 1, capacityScope: 'adapter-instance', capacityGroup, sharedDaemon, localTestOnly: true },
    validate(input) { validateChat(input, model.id); insist(!active, 'seller_capacity_busy'); },
    async *stream(input, signal) {
      validateChat(input, model.id); insist(!active, 'seller_capacity_busy'); active = true;
      const start = performance.now(), base = { ordinal: ++ordinal, startedAt: new Date().toISOString(), inputHash: sha256(encode(input)) };
      try {
        const payload = { prompt: frameMessages(input.messages), n_predict: input.maxTokens, temperature: 0, seed: 42,
          repeat_penalty: 1, stream: false, cache_prompt: false, parse_special: true, stop: ['<|im_end|>'] };
        emit({ type: 'native_started', ...base, requestBodySha256: sha256(encode(payload)), mayHaveExecuted: true });
        const response = await exchange('http://127.0.0.1:' + port, '/completion', { method: 'POST', payload, signal, timeout: LIMITS.nativeTimeoutMs });
        let bytes; try { bytes = await readBytes(response, LIMITS.responseBytes); } finally { response.destroy(); }
        insist(response.statusCode === 200, 'native_http_failure');
        const native = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const result = wrapCompletion(native, model.id, input.maxTokens), output = encode(result).toString();
        insist(Buffer.byteLength(output) <= LIMITS.outputBytes, 'oversized_chat_output');
        emit({ type: 'native_completed', ...base, completedAt: new Date().toISOString(), elapsedMs: performance.now() - start,
          nativeResponseSha256: sha256(bytes), outputHash: sha256(Buffer.from(output)), usage: result.usage });
        const chars = [...output]; for (let i = 0; i < chars.length; i += 32) yield chars.slice(i, i + 32).join('');
      } catch (error) { emit({ type: 'native_failed_no_retry', ...base, errorType: error.name }); throw error; }
      finally { active = false; }
    } };
}
