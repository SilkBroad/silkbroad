// Is our x402 resource listed in a facilitator's Bazaar? (#280) Pages through each facilitator's public
// `/discovery/resources` list and prints the entries whose resource URL contains the given text.
// Usage: node scripts/x402-listed.mjs MATCH [DISCOVERY_URL...]   (default: PayAI and Coinbase CDP)
import { pathToFileURL } from 'node:url';

export const DISCOVERY_URLS = [
  'https://facilitator.payai.network/discovery/resources',
  'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources',
];

// Returns { total, scanned, matches, error? }; fetchFn is injectable for tests.
export async function findListed(discoveryUrl, match, fetchFn = fetch, { limit = 100, maxPages = 1000, retries = 6, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const matches = [];
  let offset = 0, total = null, scanned = 0;
  for (let page = 0; page < maxPages; page++) {
    const url = `${discoveryUrl}?limit=${limit}&offset=${offset}`;
    let body;
    try {
      let res = await fetchFn(url, { signal: AbortSignal.timeout(20000) });
      // Rate limited: wait (Retry-After or doubling from 5 s) and try the same page again.
      for (let i = 0; res.status === 429 && i < retries; i++) {
        await sleep((Number(res.headers.get('retry-after')) || 5 * 2 ** i) * 1000);
        res = await fetchFn(url, { signal: AbortSignal.timeout(20000) });
      }
      if (!res.ok) return { total, scanned, matches, error: `${url} -> ${res.status}` };
      body = await res.json();
    } catch (err) {
      return { total, scanned, matches, error: `${url} -> ${err.message}` };
    }
    const items = body.items ?? body.resources ?? [];
    total = body.pagination?.total ?? total;
    scanned += items.length;
    for (const it of items) if (String(it.resource ?? '').includes(match)) matches.push(it);
    if (items.length < limit || (total != null && offset + items.length >= total)) break;
    offset += items.length;
  }
  return { total, scanned, matches };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [match, ...urls] = process.argv.slice(2);
  if (!match) { console.error('usage: node scripts/x402-listed.mjs MATCH [DISCOVERY_URL...]'); process.exit(2); }
  for (const url of urls.length ? urls : DISCOVERY_URLS) {
    const r = await findListed(url, match);
    console.log(`# ${url}\nscanned ${r.scanned} of ${r.total ?? '?'}; ${r.matches.length} match "${match}"${r.error ? `; stopped: ${r.error}` : ''}`);
    for (const m of r.matches) console.log(JSON.stringify(m).slice(0, 1500));
    console.log('');
  }
}
