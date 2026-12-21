// SPDX-License-Identifier: Apache-2.0
// Search over an x402 resale catalog (the x402-resale connector's public catalog.json:
// { count, updatedAt, atomsPerCredit, entries: [{ id, service, price, method, description, example? }] }),
// used by the MCP tool search_x402 so an agent can find a resold endpoint and buy it with buy_service.
import { insist } from './protocol.mjs';

export const DEFAULT_X402_CATALOG = 'https://silkbroad.com/x402-resale/catalog.json';
export const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
const TTL_MS = 10 * 60 * 1000;

// Every word of q must appear in the entry's description, id, method or service (case-insensitive).
export function searchEntries(entries, { q = '', maxPrice = Infinity, limit = 20 } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  for (const e of entries) {
    if (!e || typeof e.id !== 'string' || typeof e.service !== 'string' || !Number.isInteger(e.price)) continue;
    if (!(e.price <= maxPrice)) continue;
    const hay = `${e.description ?? ''} ${e.id} ${e.method ?? ''} ${e.service}`.toLowerCase();
    if (!words.every(w => hay.includes(w))) continue;
    hits.push(e);
    if (hits.length >= limit) break;
  }
  return hits;
}

// One hit as the agent needs it: what to pass to buy_service, and what it costs.
export const asOffer = (e, atomsPerCredit = 1000) => ({
  id: e.id, service: e.service, price: e.price, usd: e.price * atomsPerCredit / 1e6,
  ...(typeof e.method === 'string' ? { method: e.method } : {}),
  ...(typeof e.description === 'string' ? { description: e.description.slice(0, 500) } : {}),
  buy_service_input: { resource: e.id, input: e.example && typeof e.example === 'object' ? e.example : {} },
});

// Fetches the catalog at most every TTL_MS; a failed refresh keeps serving the last good copy.
export function catalogSource(url = DEFAULT_X402_CATALOG, { fetchImpl = fetch, now = Date.now } = {}) {
  insist(/^https?:\/\//.test(url), 'the x402 catalog must be an http(s) URL');
  let cached, at = -Infinity;
  return async () => {
    if (cached && now() - at < TTL_MS) return cached;
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const text = await response.text();
      if (text.length > MAX_CATALOG_BYTES) throw new Error('catalog too large');
      const body = JSON.parse(text);
      if (!body || !Array.isArray(body.entries)) throw new Error('catalog has no entries array');
      cached = { entries: body.entries, atomsPerCredit: Number.isInteger(body.atomsPerCredit) ? body.atomsPerCredit : 1000,
        updatedAt: body.updatedAt, count: body.entries.length };
      at = now();
    } catch (error) {
      if (!cached) throw new Error(`cannot read the x402 catalog ${url}: ${error.message}`);
    }
    return cached;
  };
}
