// SPDX-License-Identifier: Apache-2.0
// A generic HTTP API connector (#102): sell calls to any HTTP endpoint (an eSIM API, a scraping API,
// an internal API) per request. Run it with
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 3 --per unit:request \
//     --connector examples/connectors/http-api.mjs --connector-config http-api.json
// where http-api.json is, for example,
//   { "url": "https://api.example.com", "methods": ["GET"], "paths": ["/v1/status", "/v1/items/*"],
//     "secretsFile": "/etc/silkbroad/http-api-secrets.json" }
// and the secrets file holds { "headers": { "authorization": "Bearer ..." } }. Secrets stay in that file:
// they are never in the offer, the config's public details, the output or the logs.
// Buy with
//   silkbroad buy ... --service http/api-v1 --input '{"method":"GET","path":"/v1/items/42"}'
// A failed upstream call (network error, timeout, non-2xx status, oversized body) fails the job, so the
// buyer gets no receipt and is charged nothing. One successful call counts one `unit:request`.
import { readFileSync } from 'node:fs';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PIECE = 200; // bytes per yielded piece, under the node's 256-byte chunk limit

const fail = message => { throw new Error(message); };

// "/v1/status" matches exactly; "/v1/items/*" matches one or more path segments below /v1/items/.
export function pathAllowed(path, patterns) {
  return patterns.some(p => p.endsWith('/*') ? path.startsWith(p.slice(0, -1)) && path.length > p.length - 1 : path === p);
}

function readSecrets(file) {
  if (!file) return {};
  const secrets = JSON.parse(readFileSync(file, 'utf8'));
  const headers = secrets.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[a-z0-9-]+$/i.test(name) || typeof value !== 'string') fail('bad secret header ' + name);
  }
  return headers;
}

// Splits text into pieces of at most `max` UTF-8 bytes without cutting a character.
function* pieces(text, max = PIECE) {
  let piece = '';
  for (const ch of text) {
    if (Buffer.byteLength(piece) + Buffer.byteLength(ch) > max) { yield piece; piece = ''; }
    piece += ch;
  }
  if (piece) yield piece;
}

export default function httpApi(config) {
  const base = new URL(config.url ?? fail('config.url is required'));
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) fail('config.url must be http(s) without credentials');
  const methods = (config.methods ?? ['GET']).map(m => String(m).toUpperCase());
  for (const m of methods) if (!METHODS.has(m)) fail('unsupported method ' + m);
  const paths = config.paths ?? fail('config.paths is required (allowed paths, "/prefix/*" for a subtree)');
  if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === 'string' && p.startsWith('/'))) fail('config.paths must list paths starting with /');
  const maxBody = config.maxBodyBytes ?? 8192;
  const maxResponse = config.maxResponseBytes ?? 3072;
  if (!Number.isInteger(maxResponse) || maxResponse < 1 || maxResponse > 32_000) fail('maxResponseBytes must be 1-32000');
  // The answer travels inside a JSON string, which can double it; the node's default output limit is 4 KB.
  const maxOutputBytes = Math.min(65_536, maxResponse * 2 + 512);
  const timeoutMs = config.timeoutMs ?? 10_000;
  const headers = readSecrets(config.secretsFile);
  const prefix = base.pathname.replace(/\/$/, '');

  const validate = input => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('expected { method, path, query?, body? }');
    for (const k of Object.keys(input)) if (!['method', 'path', 'query', 'body'].includes(k)) fail('unknown field ' + k);
    const method = String(input.method ?? 'GET').toUpperCase();
    if (!methods.includes(method)) fail('method not allowed');
    const { path } = input;
    if (typeof path !== 'string' || !/^\/[A-Za-z0-9._~\-/]*$/.test(path) || path.includes('//') ||
      path.split('/').some(s => s === '.' || s === '..') || !pathAllowed(path, paths)) fail('path not allowed');
    if (input.query !== undefined) {
      if (!input.query || typeof input.query !== 'object' || Array.isArray(input.query)) fail('query must be an object');
      for (const v of Object.values(input.query)) if (typeof v !== 'string') fail('query values must be strings');
    }
    if (input.body !== undefined) {
      if (typeof input.body !== 'string' || Buffer.byteLength(input.body) > maxBody) fail('body must be a string of at most ' + maxBody + ' bytes');
      if (method === 'GET' || method === 'HEAD') fail('no body on ' + method);
    }
    return method;
  };

  return {
    service: config.service ?? 'http/api-v1',
    // Public: what a buyer may call, never the upstream URL's secrets or headers.
    details: { ...(config.name ? { api: config.name } : {}), methods, paths, maxResponseBytes: maxResponse, ...(maxResponse > 3072 ? { maxOutputBytes } : {}) },
    validate,
    async *run(input, { signal, meter, emit }) {
      const method = validate(input);
      const url = new URL(prefix + input.path, base);
      for (const [k, v] of Object.entries(input.query ?? {})) url.searchParams.append(k, v);
      const started = Date.now();
      const response = await fetch(url, {
        method, headers: { ...headers, ...(input.body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: input.body, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      // Read at most maxResponse bytes; a bigger body fails the call rather than delivering half of it.
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > maxResponse) { await response.body.cancel().catch(() => {}); fail('upstream response over ' + maxResponse + ' bytes'); }
        chunks.push(chunk);
      }
      emit({ event: 'upstream', method, path: input.path, status: response.status, ms: Date.now() - started }); // never headers or bodies
      if (response.status < 200 || response.status > 299) fail('upstream status ' + response.status);
      const result = JSON.stringify({
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      // Count the call only once it succeeded, and before yielding any of it.
      if (meter?.per === 'unit:request') meter.add(1);
      yield* pieces(result);
    },
  };
}
