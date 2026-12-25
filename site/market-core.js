// Sellers page logic without the DOM (test/site-market.test.mjs). The page shows the offers that independent sellers
// announced to the entry node's market directory (GET /v1/market, docs/SELL.md), as signed listings.
import { BASE_USDC } from './catalog-core.js';

export const MARKET_URL = 'https://node.silkbroad.com/v1/market';
const KEY = /^[A-Za-z0-9_-]{43}$/;
const SERVICE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*-v[1-9][0-9]*$/;
const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Listings -> rows; anything that is not a well-formed live offer is left out. Offers in real USDC come first.
export function marketRows(listings, nowSec = Date.now() / 1000) {
  const rows = [];
  for (const env of Array.isArray(listings) ? listings : []) {
    const b = env?.body;
    if (!KEY.test(env?.publicKey) || b?.side !== 'offer' || !SERVICE.test(b.service) || !(b.expiresAt > nowSec) || !Number.isSafeInteger(b.terms?.price)) continue;
    const d = b.details ?? {}, pay = d.payment;
    const real = pay?.chainId === 8453 && String(pay.token).toLowerCase() === BASE_USDC.toLowerCase() && Number.isSafeInteger(pay.atomsPerCredit);
    rows.push({
      seller: env.publicKey, service: b.service, credits: b.terms.price, per: typeof b.terms.per === 'string' ? b.terms.per : 'job',
      kind: real ? 'live' : pay ? 'test' : 'unpaid', atoms: real ? b.terms.price * pay.atomsPerCredit : null,
      description: typeof d.description === 'string' ? d.description.slice(0, 300) : '',
      example: d.exampleInput && typeof d.exampleInput === 'object' ? d.exampleInput : null,
      host: (() => { try { return new URL(b.origin).hostname; } catch { return ''; } })(),
    });
  }
  const order = { live: 0, test: 1, unpaid: 2 };
  return rows.map((r, i) => [r, i]).sort(([a, i], [b, j]) => order[a.kind] - order[b.kind] || i - j).map(([r]) => r);
}

export function searchRows(rows, { q = '', live = false } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(r => (!live || r.kind === 'live') && words.every(w => `${r.service} ${r.description} ${r.seller} ${r.host}`.toLowerCase().includes(w)));
}

export const priceLabel = r => r.kind === 'live' ? '$' + String(Number((r.atoms / 1e6).toFixed(6))).replace(/^(\d+(?:\.\d{0,2})?)$/, (_, n) => Number(n).toFixed(2))
  : r.kind === 'test' ? 'Test network' : 'Unpaid demo';
export const perLabel = r => r.per === 'job' ? 'per call' : 'per ' + r.per.replace(/^unit:/, '');

// Only per-call offers in real USDC get a ready command; other kinds need other flags (docs/SELL.md, docs/CLI.md).
export function marketBuyCommand(r) {
  if (r.kind !== 'live' || r.per !== 'job') return null;
  return [
    `node silkbroad.mjs buy --market entry --seller=${r.seller} \\`,
    `  --key buyer.key --service ${r.service} --cap ${r.credits} \\`,
    `  --input ${shellQuote(JSON.stringify(r.example ?? {}))} \\`,
    `  --pay base --pay-mainnet --pay-token ${BASE_USDC} \\`,
    `  --pay-wallet buyer.evmkey --pay-max ${r.atoms}`,
  ].join('\n');
}
