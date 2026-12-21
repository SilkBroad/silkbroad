// Network status page logic without the DOM, so `npm test` can check it (test/site-status.test.mjs).
// The page reads three live sources from the visitor's browser: the entry node's signed listings (/v1/listings),
// the resale catalog's remote MCP server (silkbroad.com/mcp, search_x402 gives the live count and refresh time),
// and Base mainnet over public JSON-RPC. The category and price breakdowns come from status-snapshot.json, which
// build.mjs writes from the same daily catalog snapshot as the /apis/ pages.
import { CATEGORIES, categorize, itemName } from './catalog-core.js';

export const NODE_ORIGIN = 'https://node.silkbroad.com';
export const MCP_URL = '/mcp';
export const BASE_RPCS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'];
export const BASESCAN = 'https://basescan.org';
// Gas of one EIP-3009 USDC payment on Base, measured on the test payments (63-80k).
export const PAYMENT_GAS = 70_000;
// The catalog connector re-reads the x402 directories several times a day; older than this counts as stale.
export const CATALOG_STALE_MS = 26 * 3600_000;

const median = sorted => sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;

// The snapshot summary: small enough to load on every visit (the full catalog is about 20 MB).
export function summarizeCatalog(catalog) {
  const entries = (catalog.entries ?? []).filter(e => e && Number.isFinite(e.price));
  const prices = entries.map(e => e.price).sort((a, b) => a - b);
  const byPrice = new Map();
  for (const p of prices) byPrice.set(p, (byPrice.get(p) ?? 0) + 1);
  const cats = new Map(CATEGORIES.map(c => [c.slug, { slug: c.slug, title: c.title, count: 0, cheapest: null }]));
  for (const e of entries) {
    const c = cats.get(e.category ?? categorize(e)) ?? cats.get('other');
    c.count++;
    if (!c.cheapest || e.price < c.cheapest.price) c.cheapest = { id: e.id, price: e.price, name: itemName(e) };
  }
  return {
    updatedAt: catalog.updatedAt ?? null,
    count: entries.length,
    atomsPerCredit: catalog.atomsPerCredit ?? 1000,
    sources: (catalog.sources ?? []).map(s => ({ source: String(s.source), read: Number(s.read) || 0 })),
    price: { min: prices[0] ?? null, median: median(prices), max: prices.at(-1) ?? null },
    histogram: [...byPrice].map(([price, count]) => ({ price, count })).sort((a, b) => a.price - b.price),
    categories: [...cats.values()].filter(c => c.count > 0).sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug)),
  };
}

// What the entry node's signed listings say: offers, price tiers, when they were last signed, the p2p route.
export function summarizeListings(listings, nowSec = Date.now() / 1000) {
  const offers = (Array.isArray(listings) ? listings : []).map(l => l?.body).filter(b => b && b.side === 'offer');
  const tiers = offers.filter(b => /^x402\/call-\d+-v1$/.test(b.service)).map(b => b.terms?.price).filter(Number.isFinite);
  const issued = offers.map(b => b.issuedAt).filter(Number.isFinite);
  const expires = offers.map(b => b.expiresAt).filter(Number.isFinite);
  const routes = [...new Set(offers.flatMap(b => b.details?.routes ?? []))];
  const services = [...new Set(offers.map(b => b.service))];
  const chainIds = [...new Set(offers.map(b => b.details?.payment?.chainId).filter(Boolean))];
  return {
    offers: offers.length,
    services: services.length,
    resaleTiers: tiers.length,
    cheapestTier: tiers.length ? Math.min(...tiers) : null,
    signedAgo: issued.length ? Math.max(0, nowSec - Math.max(...issued)) : null,
    expiresIn: expires.length ? Math.min(...expires) - nowSec : null,
    routes,
    chainIds,
    publicKey: listings?.[0]?.publicKey ?? null,
    others: services.filter(s => !s.startsWith('x402/')),
  };
}

// Overall verdict from the checks: every check is 'up', 'degraded' or 'down' (or 'pending' before it answers).
export function overall(checks) {
  const states = checks.map(c => c.state);
  if (states.includes('pending') && !states.some(s => s === 'down' || s === 'degraded')) return { state: 'pending', title: 'Checking the network...' };
  const down = checks.filter(c => c.state === 'down');
  const degraded = checks.filter(c => c.state === 'degraded');
  if (!down.length && !degraded.length) return { state: 'up', title: 'All systems operational' };
  if (down.length === checks.length) return { state: 'down', title: 'Network unreachable from your browser' };
  const names = [...down, ...degraded].map(c => c.name).join(', ');
  return { state: down.length ? 'down' : 'degraded', title: (down.length ? 'Partial outage: ' : 'Degraded: ') + names };
}

export function ago(seconds) {
  if (!Number.isFinite(seconds)) return 'unknown';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 360) / 10} h ago`;
  return `${Math.round(s / 8640) / 10} days ago`;
}

export const hexInt = h => (typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? Number(BigInt(h)) : NaN);

// A Base block from eth_getBlockByNumber: number, time, transactions, base fee, gas used share.
export function parseBlock(b) {
  if (!b || typeof b !== 'object') return null;
  const number = hexInt(b.number);
  if (!Number.isFinite(number)) return null;
  const gasLimit = hexInt(b.gasLimit);
  return {
    number,
    timestamp: hexInt(b.timestamp),
    txs: Array.isArray(b.transactions) ? b.transactions.length : 0,
    baseFeeGwei: hexInt(b.baseFeePerGas) / 1e9,
    fullness: gasLimit > 0 ? hexInt(b.gasUsed) / gasLimit : NaN,
  };
}

// Deterministic market map layout: the hub in the middle, one cluster per category on a golden-angle spiral, the
// biggest nearest the hub, each cluster's area in proportion to its entry count. Unit square coordinates.
export function layoutClusters(categories, { dotsPer = 12, maxDots = 600 } = {}) {
  const total = categories.reduce((n, c) => n + c.count, 0) || 1;
  const golden = Math.PI * (3 - Math.sqrt(5));
  const out = categories.map((c, i) => {
    const t = (i + 0.6) / (categories.length + 0.6);
    const ring = 0.2 + 0.32 * Math.sqrt(t);
    const angle = i * golden - Math.PI / 2;
    return {
      slug: c.slug, title: c.title, count: c.count, cheapest: c.cheapest,
      x: 0.5 + ring * Math.cos(angle), y: 0.5 + ring * Math.sin(angle) * 0.82,
      r: Math.max(0.03, 0.19 * Math.sqrt(c.count / total)),
      dots: Math.max(3, Math.min(maxDots, Math.round(c.count / dotsPer))),
    };
  });
  // Push overlapping clusters apart (and off the hub), in the shape of a desktop map: about 1.8 times as wide as
  // tall, where the page draws radius r as 1.25 heights (status.js pos()).
  const ax = 1.8, ar = 1.25, gap = 0.05;
  for (let step = 0; step < 120; step++) {
    for (let i = 0; i < out.length; i++) {
      const a = out[i];
      for (let j = i + 1; j < out.length; j++) {
        const b = out[j];
        const dx = (b.x - a.x) * ax, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1e-6;
        const min = (a.r + b.r) * ar + gap;
        if (d < min) {
          const k = (min - d) / 2 / d;
          a.x -= dx * k / ax; a.y -= dy * k; b.x += dx * k / ax; b.y += dy * k;
        }
      }
      const hx = (a.x - 0.5) * ax, hy = a.y - 0.5, hd = Math.hypot(hx, hy) || 1e-6, hmin = a.r * ar + 0.16;
      if (hd < hmin) { a.x = 0.5 + hx / hd * hmin / ax; a.y = 0.5 + hy / hd * hmin; }
      a.x = Math.min(0.97 - a.r * ar / ax, Math.max(0.03 + a.r * ar / ax, a.x));
      a.y = Math.min(0.94 - a.r * ar, Math.max(0.06 + a.r * ar, a.y));
    }
  }
  return out;
}

// Price ranges for the price chart, in credits (1 credit = $0.001): the ladder's tiers grouped into six bands.
export const PRICE_BANDS = [[2, 2], [3, 5], [6, 10], [11, 20], [21, 30], [31, 1000]];
export function priceBands(histogram) {
  return PRICE_BANDS.map(([lo, hi]) => ({ lo, hi, count: histogram.filter(h => h.price >= lo && h.price <= hi).reduce((n, h) => n + h.count, 0) }));
}

// Words for the live catalog spotlight: each refresh searches one of them and shows a few real hits.
export const SPOTLIGHT_WORDS = ['weather', 'translate', 'token price', 'scrape', 'geocode', 'stock', 'email', 'image', 'news', 'wallet', 'search', 'sports', 'flight', 'summarize', 'vat'];

// A small seeded random generator, so the map draws the same on every visit.
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
}
