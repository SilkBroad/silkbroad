import { realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { MAX_PROMPT, validatePrompt } from '../../src/inference.mjs';
import { insist, keys, string } from '../../src/protocol.mjs';

export const FIXTURE_ID = 'support-routing-synthetic-v1';
export const MAX_PILOT_OUTPUT = 256;
export const MAX_FILE_BYTES = 64 * 1024;
export const INSTRUCTIONS = 'Route this synthetic support ticket. billing=charges/invoices; technical=software errors; account=sign-in/profile; review=unclear or multiple queues. Return only JSON with exactly "queue" and "reason", <=256 UTF-8 bytes. Reason: 1-12 words using only stated facts; no invented causes, actions or promises. A person approves routing.\nTicket: ';

export async function readJSONFile(path) {
  let size = 0;
  const chunks = [];
  for await (const bytes of createReadStream(path)) {
    size += bytes.length;
    insist(size <= MAX_FILE_BYTES, 'offline file exceeds limit');
    chunks.push(bytes);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(Buffer.concat(chunks)));
}

export function buildPrompt(ticket) {
  string(ticket, 1, MAX_PROMPT, 'synthetic ticket');
  const prompt = INSTRUCTIONS + ticket;
  validatePrompt({ prompt }); // Includes every instruction, newline and ticket byte.
  return prompt;
}

export async function loadFixture() {
  const data = await readJSONFile(new URL('./cases.json', import.meta.url));
  keys(data, 'version', 'fixture', 'source', 'cases');
  insist(data.version === 1 && data.fixture === FIXTURE_ID &&
    data.source === 'authored-synthetic-no-customer-data', 'invalid fixture metadata');
  insist(Array.isArray(data.cases) && data.cases.length === 8, 'expected eight synthetic cases');
  const ids = new Set();
  const cases = data.cases.map(row => {
    keys(row, 'id', 'ticket');
    insist(/^route-0[1-8]$/.test(row.id) && !ids.has(row.id), 'invalid or repeated case');
    ids.add(row.id);
    const prompt = buildPrompt(row.ticket);
    return { ...row, prompt, promptBytes: Buffer.byteLength(prompt) };
  });
  return { fixture: FIXTURE_ID, cases };
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  try {
    const fixture = await loadFixture();
    console.log(JSON.stringify({ kind: 'offline-prompts-only', ...fixture,
      limits: { promptBytes: MAX_PROMPT, outputBytes: MAX_PILOT_OUTPUT } }));
  } catch {
    console.error(JSON.stringify({ status: 'invalid-fixture', modelInvoked: false }));
    process.exitCode = 2;
  }
}
