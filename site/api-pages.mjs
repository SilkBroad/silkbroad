// Static catalog pages per kind of API under /apis/, so search engines see the catalog without running JavaScript.
// build.mjs renders them from a snapshot of the live catalog (site/catalog-snapshot.json, which the `site` workflow
// downloads before building); without a snapshot there are no API pages. test/site-api-pages.test.mjs checks them.
import { buyCommand, search, usd } from './catalog-core.js';

// Each topic: page slug, title, catalog search query for "see all", and words of which ANY must appear in the
// entry's description (lower case, whole-word prefix match).
export const TOPICS = Object.freeze([
  { slug: 'weather', title: 'Weather', q: 'weather', words: ['weather', 'forecast', 'temperature', 'climate'] },
  { slug: 'crypto-prices', title: 'Crypto prices and market data', q: 'price', words: ['crypto', 'token price', 'coin', 'bitcoin', 'ethereum', 'ohlc', 'market data'] },
  { slug: 'onchain', title: 'On-chain data and wallets', q: 'wallet', words: ['wallet', 'onchain', 'on-chain', 'blockchain', 'transaction', 'smart contract', 'nft'] },
  { slug: 'defi-trading', title: 'DeFi and trading signals', q: 'trading', words: ['defi', 'trading', 'swap', 'liquidity', 'dex', 'signal', 'yield'] },
  { slug: 'stocks-finance', title: 'Stocks and finance', q: 'stock', words: ['stock', 'equity', 'finance', 'financial', 'forex', 'earnings', 'sec filing'] },
  { slug: 'web-search', title: 'Web search', q: 'search', words: ['web search', 'search engine', 'serp', 'google search', 'search the web', 'search results'] },
  { slug: 'web-scraping', title: 'Web scraping and page fetch', q: 'scrape', words: ['scrape', 'scraping', 'scraper', 'crawl', 'extract content', 'fetch url', 'web page', 'webpage'] },
  { slug: 'news', title: 'News', q: 'news', words: ['news', 'headline', 'article'] },
  { slug: 'social-media', title: 'Social media', q: 'twitter', words: ['twitter', 'tweet', 'x.com', 'reddit', 'farcaster', 'social', 'tiktok', 'instagram', 'youtube'] },
  { slug: 'llm', title: 'LLM, chat and text generation', q: 'llm', words: ['llm', 'gpt', 'chat completion', 'language model', 'claude', 'generate text', 'prompt'] },
  { slug: 'image-generation', title: 'Image generation and vision', q: 'image', words: ['image', 'picture', 'photo', 'vision', 'ocr', 'logo'] },
  { slug: 'audio-speech', title: 'Audio, speech and music', q: 'audio', words: ['audio', 'speech', 'voice', 'transcri', 'text-to-speech', 'tts', 'music'] },
  { slug: 'video', title: 'Video', q: 'video', words: ['video'] },
  { slug: 'translation', title: 'Translation and language', q: 'translat', words: ['translat', 'language detection', 'sentiment', 'summar'] },
  { slug: 'embeddings', title: 'Embeddings and vectors', q: 'embedding', words: ['embedding', 'vector'] },
  { slug: 'geo-maps', title: 'Maps, geocoding and places', q: 'location', words: ['geocod', 'map', 'location', 'address', 'place', 'ip lookup', 'geolocation', 'country'] },
  { slug: 'email-phone', title: 'Email, phone and contact validation', q: 'email', words: ['email', 'phone', 'sms', 'contact', 'lead'] },
  { slug: 'security', title: 'Security and risk checks', q: 'security', words: ['security', 'risk', 'fraud', 'scam', 'phishing', 'audit', 'malware', 'sanction'] },
  { slug: 'sports-games', title: 'Sports, games and betting', q: 'sports', words: ['sport', 'football', 'soccer', 'nba', 'nfl', 'game', 'betting', 'odds', 'prediction market'] },
  { slug: 'travel', title: 'Travel, flights and hotels', q: 'flight', words: ['flight', 'hotel', 'travel', 'airport', 'airline'] },
  { slug: 'dates-utilities', title: 'Dates, math and small utilities', q: 'date', words: ['date', 'time zone', 'timezone', 'calendar', 'math', 'calculat', 'convert', 'random', 'qr code', 'uuid', 'hash'] },
  { slug: 'research-data', title: 'Research, papers and datasets', q: 'research', words: ['research', 'paper', 'academic', 'dataset', 'patent', 'wikipedia'] },
]);

export const MAX_PER_PAGE = 100;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Words match at the start of a word, so "map" finds "maps" but not "bitmap".
export function topicMatcher(topic) {
  const re = new RegExp(`(^|[^a-z0-9])(${topic.words.map(reEsc).join('|')})`, 'i');
  return e => re.test(e.description ?? '');
}

// Topic -> entries (cheapest first, those with a description), plus counts. Topics with no entries are dropped.
export function topicPages(catalog, { max = MAX_PER_PAGE } = {}) {
  const entries = (Array.isArray(catalog?.entries) ? catalog.entries : [])
    .filter(e => e && typeof e.id === 'string' && typeof e.service === 'string' && Number.isFinite(e.price)
      && typeof e.description === 'string' && e.description.trim())
    .sort((a, b) => a.price - b.price || a.id.localeCompare(b.id));
  return TOPICS.map(t => {
    const all = entries.filter(topicMatcher(t));
    return { ...t, total: all.length, entries: all.slice(0, max), searchTotal: search(entries, { q: t.q }).length };
  }).filter(p => p.total > 0);
}

const pageShell = ({ title, description, body, header, footer, canonical }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="${esc(canonical)}">
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="../favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="../style.css">
</head>
<body>
  <div class="bg-grid" aria-hidden="true"></div>
  <div class="bg-glow" aria-hidden="true"></div>
${header}
  <main class="wrap section cat">
${body}
  </main>
${footer}
</body>
</html>
`;

const snapshotNote = catalog => catalog.updatedAt
  ? `Snapshot of the catalog from ${esc(new Date(catalog.updatedAt).toISOString().slice(0, 10))}; the <a href="../catalog.html">live catalog</a> is always current.`
  : 'The <a href="../catalog.html">live catalog</a> is always current.';

// One topic page. header/footer: the site's chrome for pages one folder deep.
export function topicPageHtml(page, catalog, { header, footer, origin }) {
  const apc = catalog.atomsPerCredit ?? 1000;
  const cheapest = page.entries[0] ? usd(page.entries[0].price, apc) : '';
  const items = page.entries.map(e => `    <article class="card cat-item">
      <div class="cat-head"><b class="cat-price">${usd(e.price, apc)}</b><code>${esc(e.service)}</code>${e.method ? `<span class="cat-method">${esc(e.method)}</span>` : ''}</div>
      <p>${esc(e.description)}</p>
      <p class="cat-id"><code>${esc(e.id)}</code></p>
      <details><summary>Buy one call</summary><pre>${esc(buyCommand(e, { atomsPerCredit: apc }))}</pre></details>
    </article>`).join('\n');
  const more = page.total > page.entries.length
    ? `<p><a class="btn btn-ghost" href="../catalog.html?q=${encodeURIComponent(page.q)}">See all ${page.total.toLocaleString('en-US')} in the catalog</a></p>` : '';
  const body = `    <p class="fine"><a href="index.html">All API categories</a></p>
    <h1>${esc(page.title)} APIs, pay per call</h1>
    <p class="sub">${page.total.toLocaleString('en-US')} ${esc(page.title.toLowerCase())} endpoints from the public x402 directories, resold on the SilkBroad network${cheapest ? ` from ${cheapest} a call` : ''}.
      No account and no API key: pay each call in USDC on Base. The seller pays the upstream only after your payment settles, and a failed call is refunded.</p>
    <p class="fine">AI agents: search all of them with the remote MCP server <code>https://silkbroad.com/mcp</code>. To buy, do the <a href="../catalog.html">one-time setup</a>, then copy an entry's buy command. ${snapshotNote(catalog)}</p>
    <div class="cat-list">
${items}
    </div>
    ${more}`;
  return pageShell({
    title: `${page.title} APIs, pay per call in USDC · SilkBroad`,
    description: `${page.total} pay-per-call ${page.title.toLowerCase()} APIs, no account or API key: pay each call in USDC on Base through SilkBroad.`,
    canonical: `${origin}/apis/${page.slug}.html`,
    body, header, footer,
  });
}

export function indexPageHtml(pages, catalog, { header, footer, origin }) {
  const list = pages.map(p => `      <li><a href="${p.slug}.html">${esc(p.title)}</a> <span class="fine">${p.total.toLocaleString('en-US')} endpoints</span></li>`).join('\n');
  const count = Number.isFinite(catalog.count) ? catalog.count : (catalog.entries?.length ?? 0);
  const body = `    <h1>Pay-per-call APIs by category</h1>
    <p class="sub">${count.toLocaleString('en-US')} paid APIs from the public x402 directories, sold on the SilkBroad network. No account, no API key: each call is paid in USDC on Base.</p>
    <ul class="cat-topics">
${list}
    </ul>
    <p>Search everything in the <a href="../catalog.html">catalog</a>, or let an AI agent search it with the remote MCP server <code>https://silkbroad.com/mcp</code>.</p>
    <p class="fine">${snapshotNote(catalog)}</p>`;
  return pageShell({
    title: 'Pay-per-call APIs by category · SilkBroad',
    description: 'Browse tens of thousands of x402 APIs by category: weather, crypto prices, web search, scraping, LLMs, images and more, each paid per call in USDC on Base.',
    canonical: `${origin}/apis/index.html`,
    body, header, footer,
  });
}
