// Find existing x402 services we could resell as SilkBroad offers (#280).
// Reads the public x402 discovery list (Coinbase "Bazaar"), keeps HTTP endpoints that take USDC on Base mainnet
// for at most --max-atoms per call, and prints them cheapest first as JSON (or a Markdown table with --markdown).
// Usage: node scripts/x402-discover.mjs [--max-atoms 50000] [--markdown] [--from FILE.json] [--json-out FILE]
// The list is only a lead: check each upstream's terms before listing it.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const DISCOVERY_URL = 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources';
export const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BASE_NETWORKS = new Set(['base', 'eip155:8453']);
const text = (value, max = 160) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

// One discovery item -> one candidate, or null when it is not payable in Base mainnet USDC within maxAtoms.
// Handles both x402 v1 requirements (network "base", maxAmountRequired) and v2 (network "eip155:8453", amount).
export function candidate(item, maxAtoms) {
  if (!item || typeof item.resource !== 'string' || !/^https:\/\//.test(item.resource)) return null;
  if (item.type !== undefined && item.type !== 'http') return null;
  const offers = (Array.isArray(item.accepts) ? item.accepts : [])
    .filter(a => a && a.scheme === 'exact' && BASE_NETWORKS.has(a.network)
      && typeof a.asset === 'string' && a.asset.toLowerCase() === BASE_USDC)
    .map(a => ({ a, atoms: Number(a.amount ?? a.maxAmountRequired) }))
    .filter(({ atoms }) => Number.isSafeInteger(atoms) && atoms > 0 && atoms <= maxAtoms)
    .sort((x, y) => x.atoms - y.atoms);
  if (offers.length === 0) return null;
  const { a, atoms } = offers[0];
  const input = a.outputSchema?.input ?? item.metadata?.input ?? {};
  return {
    url: item.resource,
    atoms,
    usd: atoms / 1e6,
    method: text(input.method, 10).toUpperCase() || 'GET',
    description: text(a.description || item.metadata?.description || item.description),
    payTo: a.payTo,
    host: new URL(item.resource).host,
    lastUpdated: item.lastUpdated ?? null,
  };
}

// All candidates, cheapest first, at most one per URL.
export function candidates(items, maxAtoms = 50000) {
  const byUrl = new Map();
  for (const item of items) {
    const c = candidate(item, maxAtoms);
    if (c && (!byUrl.has(c.url) || byUrl.get(c.url).atoms > c.atoms)) byUrl.set(c.url, c);
  }
  return [...byUrl.values()].sort((x, y) => x.atoms - y.atoms || x.url.localeCompare(y.url));
}

export function markdown(list) {
  const cell = s => String(s).replace(/\|/g, '\\|');
  return ['| $/call | Method | URL | Description |', '|---|---|---|---|',
    ...list.map(c => `| ${c.usd} | ${c.method} | ${cell(c.url)} | ${cell(c.description)} |`)].join('\n');
}

// Pages through the discovery list; fetchJson is injectable for tests.
export async function discover(fetchJson, { limit = 100, maxPages = 50 } = {}) {
  const items = [];
  for (let page = 0; page < maxPages; page++) {
    const body = await fetchJson(`${DISCOVERY_URL}?type=http&limit=${limit}&offset=${page * limit}`);
    const got = Array.isArray(body?.items) ? body.items : [];
    items.push(...got);
    const total = Number(body?.pagination?.total);
    if (got.length < limit || (Number.isFinite(total) && items.length >= total)) break;
  }
  return items;
}

async function main(argv) {
  const arg = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
  const maxAtoms = Number(arg('--max-atoms') ?? 50000);
  if (!Number.isSafeInteger(maxAtoms) || maxAtoms <= 0) throw new Error('--max-atoms must be a positive whole number');
  const from = arg('--from');
  const items = from ? JSON.parse(await readFile(from, 'utf8')).items : await discover(async url => {
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`discovery list answered HTTP ${response.status}`);
    return response.json();
  });
  const list = candidates(items, maxAtoms);
  if (arg('--json-out')) await writeFile(arg('--json-out'), `${JSON.stringify(list, null, 2)}\n`);
  process.stdout.write(argv.includes('--markdown')
    ? `${items.length} listed, ${list.length} take Base USDC <= $${maxAtoms / 1e6}/call\n\n${markdown(list)}\n`
    : `${JSON.stringify(list, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1); });
}
