// Two-way sync (#280): list our x402 origin in the agent402.tools index. Its registration is one public POST
// (no account, no review queue); its crawler reads the origin's /.well-known/x402 manifest and re-probes the 402s
// every 30 minutes, and its router may pay a Base seller with no settlement history under a small per-call ceiling.
// Usage: node scripts/agent402-register.mjs ORIGIN
import { pathToFileURL } from 'node:url';

export const AGENT402 = 'https://agent402.tools';

// Returns { origin, status, body }; fetchFn is injectable for tests.
export async function register(origin, { base = AGENT402, fetchFn = fetch } = {}) {
  origin = new URL(origin).origin;
  const res = await fetchFn(`${base}/api/index/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ origin }), signal: AbortSignal.timeout(120000) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text.slice(0, 2000); }
  // A 200 can still refuse: { listed: false, error } (e.g. the submission list is full).
  return { origin, status: res.status, ok: res.ok && body?.listed !== false, body };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const origin = process.argv[2];
  if (!origin) { console.error('usage: node scripts/agent402-register.mjs ORIGIN'); process.exit(2); }
  const result = await register(origin);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
