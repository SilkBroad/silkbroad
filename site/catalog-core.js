// Catalog page logic without the DOM, so `npm test` can check it (test/site-catalog.test.mjs).
// The catalog is the x402 resale connector's public /catalog.json: { count, updatedAt, atomsPerCredit, entries:
// [{ id, service, price, method, description, example? }] }, price in credits (1 credit = $0.001 USDC).

export const ENTRY = Object.freeze({
  id: '0GTR36M7UErkTwI6uVlFoHV1M6v8KfudwqKc23axdAU',
  origin: 'https://node.silkbroad.com',
});
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const CATALOG_PATH = '/x402-resale/catalog.json';

// Zero-install search: a read-only remote MCP server (streamable HTTP) with the search_x402 tool over this catalog.
// Served by the x402 resale connector; buying still needs the local CLI below (the buyer's keys never leave them).
export const REMOTE_MCP_URL = 'https://silkbroad.com/mcp';
export const REMOTE_MCP_ADD = `claude mcp add --transport http silkbroad-search ${REMOTE_MCP_URL}`;

// server.json for the official MCP Registry (registry.modelcontextprotocol.io); the repository root keeps a copy.
export function serverJson() {
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'com.silkbroad/x402-catalog',
    title: 'SilkBroad x402 catalog',
    description: 'Search ~60,000 pay-per-call x402 APIs (USDC on Base) resold on the SilkBroad network.',
    version: '1.0.0',
    websiteUrl: 'https://silkbroad.com/catalog.html',
    repository: { url: 'https://github.com/SilkBroad/connectors', source: 'github' },
    remotes: [{ type: 'streamable-http', url: REMOTE_MCP_URL }],
  };
}

// Categories for browsing. Each entry gets exactly one: the category with the most matching words in its
// description and example input field names (ties go to the earlier category); nothing matches -> 'other'.
// Words match at the start of a word, so "map" finds "maps" but not "bitmap". `q` is the catalog search for it.
export const CATEGORIES = Object.freeze([
  { slug: 'weather', title: 'Weather', words: ['weather', 'forecast', 'temperature', 'climate', 'rain', 'humidity', 'uv index', 'air quality'] },
  { slug: 'crypto-prices', title: 'Crypto prices and market data', words: ['crypto', 'token price', 'coin', 'bitcoin', 'btc', 'ethereum', 'eth price', 'solana', 'ohlc', 'market data', 'market cap', 'price feed', 'candles', 'memecoin', 'altcoin'] },
  { slug: 'onchain', title: 'On-chain data and wallets', words: ['wallet', 'onchain', 'on-chain', 'blockchain', 'transaction', 'smart contract', 'nft', 'erc20', 'erc-20', 'token holder', 'address balance', 'gas', 'block', 'ens', 'base chain', 'evm'] },
  { slug: 'defi-trading', title: 'DeFi and trading signals', words: ['defi', 'trading', 'trade', 'swap', 'liquidity', 'dex', 'signal', 'yield', 'arbitrage', 'perp', 'lending', 'whale', 'pump'] },
  { slug: 'stocks-finance', title: 'Stocks and finance', words: ['stock', 'equity', 'equities', 'finance', 'financial', 'forex', 'fx rate', 'exchange rate', 'currency', 'earnings', 'sec filing', 'ticker', 'nasdaq', 'invoice', 'tax', 'credit score'] },
  { slug: 'web-search', title: 'Web search', words: ['web search', 'search engine', 'serp', 'google search', 'search the web', 'search results', 'bing', 'duckduckgo', 'perplexity'] },
  { slug: 'web-scraping', title: 'Web scraping and page fetch', words: ['scrape', 'scraping', 'scraper', 'crawl', 'extract content', 'fetch url', 'web page', 'webpage', 'website', 'html', 'markdown', 'screenshot', 'url'] },
  { slug: 'news', title: 'News', words: ['news', 'headline', 'article', 'blog', 'rss'] },
  { slug: 'social-media', title: 'Social media', words: ['twitter', 'tweet', 'x.com', 'reddit', 'farcaster', 'social', 'tiktok', 'instagram', 'youtube', 'linkedin', 'telegram', 'discord', 'followers', 'influencer'] },
  { slug: 'llm', title: 'LLM, chat and text generation', words: ['llm', 'gpt', 'chat completion', 'chat', 'language model', 'claude', 'openai', 'anthropic', 'gemini', 'llama', 'generate text', 'prompt', 'ai agent', 'agent', 'inference', 'completion', 'assistant', 'answer'] },
  { slug: 'image-generation', title: 'Image generation and vision', words: ['image', 'picture', 'photo', 'vision', 'ocr', 'logo', 'avatar', 'meme', 'art', 'illustration', 'stable diffusion', 'dall-e', 'flux'] },
  { slug: 'audio-speech', title: 'Audio, speech and music', words: ['audio', 'speech', 'voice', 'transcri', 'text-to-speech', 'tts', 'music', 'song', 'podcast'] },
  { slug: 'video', title: 'Video', words: ['video', 'movie', 'film', 'stream'] },
  { slug: 'translation', title: 'Translation and text analysis', words: ['translat', 'language detection', 'sentiment', 'summar', 'classif', 'keyword', 'grammar', 'rewrite', 'paraphras', 'text analysis', 'nlp'] },
  { slug: 'embeddings', title: 'Embeddings and vectors', words: ['embedding', 'vector', 'semantic search', 'rerank'] },
  { slug: 'geo-maps', title: 'Maps, geocoding and places', words: ['geocod', 'map', 'location', 'address', 'place', 'ip lookup', 'geolocation', 'country', 'city', 'latitude', 'longitude', 'zip code', 'postal'] },
  { slug: 'email-phone', title: 'Email, phone and contacts', words: ['email', 'phone', 'sms', 'contact', 'lead', 'enrich', 'company data', 'person'] },
  { slug: 'security', title: 'Security and risk checks', words: ['security', 'risk', 'fraud', 'scam', 'phishing', 'audit', 'malware', 'sanction', 'honeypot', 'rug', 'vulnerab', 'compliance', 'kyc', 'aml'] },
  { slug: 'sports-games', title: 'Sports, games and betting', words: ['sport', 'football', 'soccer', 'nba', 'nfl', 'game', 'gaming', 'betting', 'odds', 'prediction market', 'polymarket', 'kalshi', 'casino', 'lottery', 'horoscope', 'tarot'] },
  { slug: 'travel', title: 'Travel, flights and hotels', words: ['flight', 'hotel', 'travel', 'airport', 'airline', 'booking', 'trip'] },
  { slug: 'code-dev', title: 'Developer tools and code', words: ['code', 'github', 'api key', 'json', 'regex', 'compile', 'deploy', 'sandbox', 'execute', 'developer', 'dns', 'domain', 'whois', 'ssl', 'uptime', 'ping', 'test'] },
  { slug: 'dates-utilities', title: 'Dates, math and small utilities', words: ['date', 'time zone', 'timezone', 'calendar', 'math', 'calculat', 'convert', 'random', 'qr code', 'uuid', 'hash', 'joke', 'quote', 'fact', 'echo', 'hello'] },
  { slug: 'research-data', title: 'Research, papers and datasets', words: ['research', 'paper', 'academic', 'dataset', 'patent', 'wikipedia', 'knowledge', 'statistic', 'report', 'analysis', 'insight'] },
  { slug: 'other', title: 'Other', words: [] },
]);

const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MATCHERS = CATEGORIES.filter(c => c.words.length).map(c => ({
  slug: c.slug,
  res: c.words.map(w => new RegExp(`(^|[^a-z0-9])${reEsc(w)}`, 'i')),
}));

// Text the category is judged on: the description plus the example input's field names (e.g. "city", "symbol").
const categoryText = e => `${e.description ?? ''} ${e.example && typeof e.example === 'object' ? Object.keys(e.example).join(' ') : ''}`;

export function categorize(entry) {
  const text = categoryText(entry);
  let best = 'other', bestScore = 0;
  for (const m of MATCHERS) {
    let score = 0;
    for (const re of m.res) if (re.test(text)) score++;
    if (score > bestScore) { best = m.slug; bestScore = score; }
  }
  return best;
}

export const categoryOf = slug => CATEGORIES.find(c => c.slug === slug) ?? CATEGORIES[CATEGORIES.length - 1];

// Item pages live at /api/<id>.html (built from the daily catalog snapshot; the server redirects ids that have no
// page yet to the catalog search). Ids are the connector's 16 hex digit hash of the upstream URL, stable across refreshes.
export const ITEM_ID = /^[0-9a-f]{16}$/;
export const itemPath = entry => `api/${entry.id}.html`;

// A short human name for an entry: the first sentence of its description, cut at a word near 70 characters.
export function itemName(entry) {
  const d = String(entry.description ?? '').trim();
  if (!d) return `x402 endpoint ${entry.id}`;
  let s = d.split(/(?<=[.!?])\s+/)[0].replace(/[.:;,\s]+$/, '');
  if (s.length > 70) s = s.slice(0, 70).replace(/\s+\S*$/, '') + '...';
  return s;
}

export const usd = (credits, atomsPerCredit = 1000) => '$' + (credits * atomsPerCredit / 1e6).toFixed(3);

// Words in the query must all appear in the description, id, method or service (case-insensitive).
// category: only entries in that category (categorize()); entries may carry it precomputed as e.category.
export function search(entries, { q = '', maxPrice = Infinity, category = '' } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(e => {
    if (!(e.price <= maxPrice)) return false;
    if (category && (e.category ?? categorize(e)) !== category) return false;
    if (!words.length) return true;
    const hay = `${e.description ?? ''} ${e.id} ${e.method ?? ''} ${e.service}`.toLowerCase();
    return words.every(w => hay.includes(w));
  });
}

const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The CLI takes peer origins as https://HOST:PORT (src/protocol.mjs peerOrigin).
export const withPort = origin => /^https:\/\/[^:/]+$/.test(origin) ? origin + ':443' : origin;

// One command that buys one call of the entry from the entry node, paid in Base mainnet USDC. No --node: the CLI
// reads the entry node's own signed listings, so the buyer runs no node.
export function buyCommand(entry, { atomsPerCredit = 1000, entryNode = ENTRY } = {}) {
  const input = { resource: entry.id, input: entry.example ?? {} };
  const origin = withPort(entryNode.origin);
  return [
    `node silkbroad.mjs buy --key buyer.key \\`,
    `  --peer ${entryNode.id}@${origin} --peer-cert ${entryNode.id}=public \\`,
    `  --service ${entry.service} --cap ${entry.price} \\`,
    `  --input ${shellQuote(JSON.stringify(input))} \\`,
    `  --pay base --pay-mainnet --pay-token ${BASE_USDC} \\`,
    `  --pay-wallet buyer.evmkey --pay-max ${entry.price * atomsPerCredit}`,
  ].join('\n');
}

export const CLI_PATH = '/silkbroad.mjs';
export const SETUP = [
  'curl -fsSLO https://silkbroad.com/silkbroad.mjs     # the whole CLI in one file; needs only Node 22.13+',
  'node silkbroad.mjs keygen --out buyer.key           # your SilkBroad identity',
  'node silkbroad.mjs wallet --out buyer.evmkey        # new Base wallet: prints its address',
  '# send a little USDC on Base to that address, then copy a buy command below',
].join('\n');

// For agents: the same CLI as an MCP server (stdio). Tools: search_x402 (this catalog), list_offers, buy_service
// (input = an entry's buy_service_input), get_budget, get_receipt. --cap caps credits per call; --pay-max the atoms.
export function mcpCommand({ cap = 50, atomsPerCredit = 1000, entryNode = ENTRY } = {}) {
  const origin = withPort(entryNode.origin);
  return [
    `claude mcp add silkbroad -- node "$PWD/silkbroad.mjs" mcp --key "$PWD/buyer.key" \\`,
    `  --peer ${entryNode.id}@${origin} --peer-cert ${entryNode.id}=public --cap ${cap} \\`,
    `  --pay base --pay-mainnet --pay-token ${BASE_USDC} \\`,
    `  --pay-wallet "$PWD/buyer.evmkey" --pay-max ${cap * atomsPerCredit}`,
  ].join('\n');
}
