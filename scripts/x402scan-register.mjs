// Two-way sync (#280): list our x402 origin on x402scan.com, the explorer x402 agents search. Uses x402scan's public
// registration (the "add resource" form: no account, no sign-in). x402scan reads the origin's /openapi.json and probes
// each paid operation for a v2 402 before listing it. Usage: node scripts/x402scan-register.mjs ORIGIN [--check]
// --check only asks which endpoints x402scan can discover there, without registering.
import { pathToFileURL } from 'node:url';

export const X402SCAN = 'https://www.x402scan.com';

// tRPC call (superjson transformer, non-batched). fetchFn is injectable for tests.
// procedure is relative to public.resources unless router names another public router path (e.g. 'sellers.bazaar').
export async function x402scan(procedure, input, { mutation = false, router = 'resources', base = X402SCAN, fetchFn = fetch } = {}) {
  const url = `${base}/api/trpc/public.${router}.${procedure}`;
  const payload = JSON.stringify({ json: input });
  const res = mutation
    ? await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, signal: AbortSignal.timeout(120000) })
    : await fetchFn(url + '?input=' + encodeURIComponent(payload), { signal: AbortSignal.timeout(60000) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`${procedure}: HTTP ${res.status}: ${text.slice(0, 500)}`); }
  if (body.error) throw new Error(`${procedure}: ${JSON.stringify(body.error.json?.message ?? body.error).slice(0, 500)}`);
  return body.result?.data?.json;
}

export async function register(origin, { check = false, ...options } = {}) {
  origin = new URL(origin).origin;
  const discovered = await x402scan('checkDiscovery', { origin, bustCache: true }, options);
  if (check) return { origin, discovered };
  const registered = await x402scan('registerFromOrigin', { origin }, { ...options, mutation: true });
  return { origin, discovered, registered };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const origin = args.find(a => !a.startsWith('--'));
  if (!origin) { console.error('usage: node scripts/x402scan-register.mjs ORIGIN [--check]'); process.exit(2); }
  const result = await register(origin, { check: args.includes('--check') });
  console.log(JSON.stringify(result, null, 2));
  if (result.registered && result.registered.success !== true) process.exitCode = 1;
}
