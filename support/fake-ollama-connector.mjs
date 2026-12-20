#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Test stand-in for @silkbroad/connector-ollama (SilkBroad/connectors): a JSON-lines connector that streams
// inference/ollama-v1 replies from support/fake-ollama.mjs, so node tests see real upstream calls and cancels
// without installing the package. The package's own tests cover the full Ollama contract.
//   --connector-cmd "node support/fake-ollama-connector.mjs --model fixture:unit --port PORT"
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const { values: o } = parseArgs({ options: { model: { type: 'string' }, port: { type: 'string' } } });
const url = 'http://127.0.0.1:' + o.port + '/api/generate';
const upstreamModel = o.model + ':local';
const OPTIONS = { num_ctx: 2048, num_predict: 128, temperature: 0 };
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const problem = input => input && Object.keys(input).join() === 'prompt' && typeof input.prompt === 'string' &&
  Buffer.byteLength(input.prompt) >= 1 && Buffer.byteLength(input.prompt) <= 512 ? null : 'prompt must be 1-512 UTF-8 bytes';

async function run({ id, input }, signal) {
  const error = problem(input);
  if (error) return send({ type: 'error', id, code: 'bad_input', message: error });
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: upstreamModel, prompt: input.prompt, stream: true, think: false, options: OPTIONS }) });
    if (response.status !== 200) throw new Error('local Ollama unavailable');
    let done = false, size = 0, pending = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      for (let i; (i = pending.indexOf('\n')) !== -1; pending = pending.slice(i + 1)) {
        const row = JSON.parse(pending.slice(0, i));
        if (done || row.error !== undefined || row.model !== upstreamModel || typeof row.response !== 'string') throw new Error('invalid local Ollama stream');
        done = row.done === true;
        size += Buffer.byteLength(row.response);
        if (size > 4096) throw new Error('oversized local Ollama output');
        if (row.response) send({ type: 'piece', id, text: row.response });
      }
    }
    if (!done) throw new Error('local Ollama stream ended without a complete result');
    send({ type: 'done', id });
  } catch (cause) {
    if (!signal.aborted) send({ type: 'error', id, code: 'failed', message: cause.message });
  }
}

const open = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'describe') {
    send({ type: 'describe', service: 'inference/ollama-v1', details: { execution: 'ollama-loopback', model: o.model }, meters: [] });
  } else if (m.type === 'validate') {
    const error = problem(m.input);
    send(error ? { type: 'error', id: m.id, code: 'bad_input', message: error } : { type: 'valid', id: m.id });
  } else if (m.type === 'run') {
    const controller = new AbortController();
    open.set(m.id, controller);
    run(m, controller.signal).finally(() => open.delete(m.id));
  } else if (m.type === 'cancel') {
    open.get(m.id)?.abort();
  }
}
// The node is gone (stdin closed): stop at once, even mid-job, so no orphan holds the node's stderr open.
process.exit(0);
