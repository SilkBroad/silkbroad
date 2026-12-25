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
// A word matches whole, case-insensitive, also with a plural or -ed/-ing/-er ending ("map" finds "maps", not
// "bitmap"); a word ending in * matches any word that starts with it ("translat*" finds "translation").
export const CATEGORIES = Object.freeze([
  { slug: 'llm', title: 'LLM, chat and text generation', words: ['llm', 'gpt*', 'chat completion', 'chat', 'language model', 'claude', 'openai', 'anthropic', 'gemini', 'llama', 'mistral', 'deepseek', 'qwen', 'grok', 'generate text', 'text generation', 'prompt', 'inference', 'max_tokens', 'messages', 'model', 'openrouter', 'abliterated', 'rag'] },
  { slug: 'image-generation', title: 'Images and vision', words: ['image', 'picture', 'photo', 'vision', 'ocr', 'logo', 'avatar', 'meme', 'illustration', 'stable diffusion', 'dall-e', 'midjourney', 'pixel', 'png', 'jpeg', 'svg', 'thumbnail', 'background removal', 'upscal*', 'face'] },
  { slug: 'audio-speech', title: 'Audio, speech and music', words: ['audio', 'speech', 'voice', 'transcri*', 'text-to-speech', 'tts', 'music', 'song', 'podcast', 'sound', 'wav', 'mp3', 'aiff'] },
  { slug: 'video', title: 'Video', words: ['video', 'movie', 'film', 'youtube', 'stream', 'clip', 'anime'] },
  { slug: 'translation', title: 'Translation and text analysis', words: ['translat*', 'language detection', 'detect the language', 'sentiment', 'summar*', 'classif*', 'grammar', 'rewrite', 'paraphras*', 'text analysis', 'nlp', 'readability', 'spell*', 'word count', 'tokeniz*'] },
  { slug: 'embeddings', title: 'Embeddings and vectors', words: ['embedding', 'vector', 'semantic search', 'rerank', 'similarity'] },
  { slug: 'web-search', title: 'Web search', words: ['web search', 'search engine', 'serp', 'google search', 'search the web', 'search results', 'bing', 'duckduckgo', 'ddg', 'perplexity', 'exa', 'tavily', 'brave search'] },
  { slug: 'web-scraping', title: 'Web scraping and page fetch', words: ['scrape', 'scraping', 'crawl', 'extract content', 'fetch url', 'web page', 'webpage', 'website', 'html', 'markdown', 'screenshot', 'url', 'browser', 'headless', 'readable text'] },
  { slug: 'seo-marketing', title: 'SEO, marketing and ads', words: ['seo', 'marketing', 'ads', 'advertis*', 'ad copy', 'keyword', 'canonical', 'breadcrumb', 'meta tag', 'backlink', 'campaign', 'brand', 'copywrit*', 'landing page', 'conversion', 'heading hierarchy', 'preload', 'resource hint', 'structured data', 'schema.org', 'people-also-ask', 'autocomplete', 'audience', 'newsletter', 'headline'] },
  { slug: 'news', title: 'News', words: ['news', 'article', 'blog', 'rss', 'press release', 'coverage', 'journal'] },
  { slug: 'social-media', title: 'Social media', words: ['twitter', 'tweet', 'x.com', 'reddit', 'subreddit', 'farcaster', 'social', 'social media', 'tiktok', 'instagram', 'linkedin', 'telegram', 'discord', 'follower', 'influencer', 'kol', 'creator', 'post', 'zora', 'lens', 'bluesky', 'mastodon'] },
  { slug: 'crypto-prices', title: 'Crypto prices and market data', words: ['crypto', 'cryptocurrency', 'cryptocurrencies', 'token price', 'coin', 'coingecko', 'bitcoin', 'btc', 'ethereum', 'eth', 'solana', 'sol', 'ohlc', 'ohlcv', 'market data', 'market cap', 'price feed', 'candle', 'memecoin', 'altcoin', 'stablecoin', 'hbar', 'xrp', 'doge', 'ada', 'spot price', 'last price', 'usd price', 'price of', 'binance', 'mexc', 'kraken', 'hyperliquid', 'defillama', 'funding rate', 'open interest'] },
  { slug: 'onchain', title: 'On-chain data and wallets', words: ['wallet', 'onchain', 'on-chain', 'blockchain', 'transaction', 'smart contract', 'contract', 'nft', 'erc20', 'erc-20', 'erc721', 'token holder', 'holder', 'balance', 'gas', 'block', 'ens', 'basescan', 'etherscan', 'evm', 'chain id', 'tx', 'txhash', 'wallet address', 'contract address', 'mint', 'airdrop', 'bridge', 'cctp', 'erc-8004', 'tvl', 'ethereum', 'solana', 'gas price'] },
  { slug: 'defi-trading', title: 'DeFi and trading', words: ['defi', 'trading', 'trade', 'trader', 'swap', 'liquidity', 'dex', 'signal', 'yield', 'arbitrage', 'perp', 'perpetual', 'lending', 'aave', 'uniswap', 'whale', 'pump', 'order book', 'orderbook', 'slippage', 'apy', 'apr', 'vault', 'staking', 'liquidation', 'momentum', 'rug', 'launch', 'sniper'] },
  { slug: 'stocks-finance', title: 'Stocks, finance and accounting', words: ['stock', 'equity', 'equities', 'finance', 'financial', 'forex', 'fx', 'exchange rate', 'currency', 'earnings', 'sec', 'edgar', 'filing', 'ticker', 'nasdaq', 'nyse', 'invoice', 'tax', 'credit', 'accounting', 'cashflow', 'cash flow', 'hedge', 'capital', 'ifrs', 'ifric', 'gaap', 'kelly', 'break-even', 'revenue', 'budget', 'loan', 'mortgage', 'iban', 'bank', 'interest rate', 'inflation', 'gdp', 'fred', 'economic', 'volatility', 'option', 'dark pool', 'portfolio', 'dividend', 'bond', 'payroll', 'salary', 'pricing', 'cost', 'insolvency', 'expected shortfall'] },
  { slug: 'prediction-markets', title: 'Prediction markets, sports and games', words: ['prediction market', 'polymarket', 'kalshi', 'odds', 'betting', 'bet', 'sport', 'football', 'soccer', 'nba', 'nfl', 'mlb', 'nhl', 'tennis', 'padel', 'game', 'gaming', 'casino', 'lottery', 'dice', 'd&d', 'tabletop', 'chess', 'poker', 'pokemon', 'steam', 'esports', 'match', 'team', 'player'] },
  { slug: 'geo-maps', title: 'Maps, geocoding and places', words: ['geocod*', 'map', 'location', 'place', 'ip lookup', 'ip address', 'geolocation', 'country', 'countries', 'city', 'latitude', 'longitude', 'lat', 'lon', 'lng', 'zip code', 'postal', 'route', 'distance', 'gps', 'polyline', 'openstreetmap', 'osm', 'coordinates', 'timezone', 'nearby', 'radius'] },
  { slug: 'travel', title: 'Travel, transport and food', words: ['flight', 'hotel', 'travel', 'airport', 'airline', 'aircraft', 'booking', 'trip', 'transit', 'train', 'bus', 'restaurant', 'food', 'meal', 'recipe', 'menu', 'tourism', 'vehicle', 'car', 'vin', 'nhtsa', 'traffic', 'parking', 'ev charging', 'ads-b'] },
  { slug: 'weather', title: 'Weather, environment and energy', words: ['weather', 'forecast', 'temperature', 'climate', 'rain', 'precipitation', 'wind', 'humidity', 'uv index', 'air quality', 'pollution', 'tide', 'flood', 'earthquake', 'seismic', 'usgs', 'noaa', 'storm', 'snow', 'frost', 'freez*', 'station', 'hourly observations', 'electricity', 'energy', 'power price', 'solar', 'carbon', 'emission', 'battery', 'grid'] },
  { slug: 'commerce', title: 'Shopping, products and real estate', words: ['product', 'amazon', 'shopping', 'shop', 'ecommerce', 'e-commerce', 'upc', 'ean', 'barcode', 'asin', 'store', 'retail', 'order', 'shipping', 'shipment', 'parcel', 'freight', 'logistic*', 'package weight', 'real estate', 'property', 'properties', 'rent', 'rental', 'house', 'housing', 'dwelling', 'zoning', 'listing', 'recall', 'review', 'coupon', 'discount', 'sku', 'inventory'] },
  { slug: 'email-phone', title: 'Email, phone and people data', words: ['email', 'inbox', 'phone', 'sms', 'contact', 'lead', 'enrich*', 'company', 'companies', 'kyb', 'person', 'people', 'profile', 'resume', 'job', 'jobs', 'hiring', 'employer', 'domain owner', 'otp', 'verification code'] },
  { slug: 'security', title: 'Security, risk and compliance', words: ['security', 'risk', 'fraud', 'scam', 'phishing', 'audit', 'auditor', 'malware', 'sanction', 'honeypot', 'rug pull', 'vulnerab*', 'cve', 'compliance', 'kyc', 'aml', 'guardrail', 'guard', 'threat', 'exploit', 'attack', 'safety', 'safe', 'unsafe', 'trust', 'verify', 'verified', 'reputation', 'spam', 'bot detection', 'captcha', 'cookie', 'httponly', 'ssl', 'tls', 'certificate', 'header'] },
  { slug: 'health', title: 'Health and medicine', words: ['health', 'medical', 'medicine', 'clinical', 'clinicaltrials.gov', 'patient', 'patients', 'drug', 'disease', 'diagnos*', 'symptom', 'mortality', 'icu', 'heart', 'cardiac', 'cancer', 'hospital', 'medicare', 'medicaid', 'fda', 'nutrition', 'calorie', 'fitness', 'bmi', 'body surface', 'pubmed', 'gene', 'protein', 'dna', 'delirium', 'syndrome', 'allergy', 'allergen', 'therapy', 'dose', 'dosing', 'pregnan*', 'rome iv', 'mental', 'sleep', 'score'] },
  { slug: 'government-data', title: 'Government, legal and public data', words: ['government', 'federal', 'federal register', 'census', 'public data', 'open data', 'ckan', 'portal', 'socrata', 'data.gov', 'permit', 'parcel id', 'court', 'law', 'legal', 'legislation', 'regulation', 'regulatory', 'statute', 'act', 'gazette', 'election', 'ballot', 'voting', 'vote', 'public records', 'municipal', 'county', 'state', 'sdg', 'un', 'eu', 'unemployment', 'labor', 'labour', 'benefit', 'agency', 'license', 'trademark', 'patent'] },
  { slug: 'research-data', title: 'Research, science and math', words: ['research', 'paper', 'academic', 'arxiv', 'doi', 'citation', 'bibtex', 'dataset', 'wikipedia', 'wikidata', 'knowledge', 'statistic*', 'math', 'mathematic*', 'integer', 'prime', 'algebra*', 'matrix', 'equation', 'formula', 'probabilit*', 'distribution', 'regression', 'physics', 'chemistry', 'chemical', 'compound', 'molecul*', 'quantum', 'qubit', 'astronomy', 'planet', 'museum', 'history', 'tableau', 'theorem', 'graph', 'geometry', 'median', 'percentile', 'inequality', 'harmonic', 'gcd', 'fibonacci'] },
  { slug: 'code-dev', title: 'Developer tools and code', words: ['code', 'github', 'git', 'api key', 'json schema', 'yaml', 'xml', 'csv', 'regex', 'compile', 'deploy', 'sandbox', 'execute', 'developer', 'dns', 'domain', 'whois', 'uptime', 'ping', 'package', 'npm', 'pypi', 'cargo', 'crate', 'maven', 'nuget', 'go module', 'dependency', 'dependencies', 'sdk', 'mcp', 'webhook', 'vercel', 'docker', 'kubernetes', 'linux', 'python', 'javascript', 'typescript', 'rust', 'sql', 'database', 'cron', 'user-agent', 'http status', 'http header', 'manifest', 'schema', 'log', 'pdf', 'file', 'spreadsheet', 'xlsx', 'storage', 'upload', 'cache'] },
  { slug: 'dates-utilities', title: 'Dates, conversions and small utilities', words: ['date', 'time zone', 'calendar', 'holiday', 'convert', 'conversion', 'unit', 'random', 'qr code', 'qr', 'uuid', 'hash', 'checksum', 'md5', 'sha-256', 'base64', 'hex', 'encode', 'decode', 'mime', 'timestamp', 'iso 8601', 'duration', 'joke', 'quote', 'fact', 'echo', 'hello', 'ping', 'demo', 'test', 'horoscope', 'tarot', 'astrology', 'password', 'color', 'calculat*', 'percentage', 'schedule'] },
  { slug: 'other', title: 'Other', words: [] },
]);

const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = w => w.endsWith('*')
  ? `(?<![a-z0-9])${reEsc(w.slice(0, -1))}`
  : `(?<![a-z0-9])${reEsc(w)}(?:s|es|ed|ing|er|ers|d)?(?![a-z0-9])`;
const MATCHERS = CATEGORIES.filter(c => c.words.length).map(c => ({
  slug: c.slug,
  res: c.words.map(w => new RegExp(wordRe(w), 'i')),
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

// "123 buyers in 30 days" for an API whose source reports paying wallets, '' for the rest.
export const buyersNote = entry => Number.isSafeInteger(entry.buyers) && entry.buyers > 0
  ? `${entry.buyers.toLocaleString('en-US')} buyer${entry.buyers === 1 ? '' : 's'} in 30 days` : '';
export const BUYERS_MEANING = 'Buyers are wallets that paid the original API directly in the last 30 days, as Coinbase\'s x402 list reports it. They are not sales on SilkBroad.';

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

// The same entry as a plain x402 URL, for buyers who already have an x402 wallet: nothing of SilkBroad's to install.
// GET takes the input as the query and POST as a JSON body; the seller calls the upstream with its own method.
export const X402_CALL_URL = 'https://silkbroad.com/x402-resale/call';
const scalar = v => ['string', 'number', 'boolean'].includes(typeof v);
export function plainCall(entry) {
  const input = entry.example ?? {};
  const url = new URL(`${X402_CALL_URL}/${entry.id}`);
  if (entry.method !== 'GET' || !Object.values(input).every(scalar)) return { method: 'POST', url: url.href, body: input };
  for (const [k, v] of Object.entries(input)) url.searchParams.set(k, String(v));
  return { method: 'GET', url: url.href };
}

// One paid call of the entry with the standard x402 client packages.
export function x402Snippet(entry) {
  const call = plainCall(entry);
  const url = JSON.stringify(call.url);
  return [
    '// npm install @x402/fetch @x402/evm viem',
    "import { wrapFetchWithPaymentFromConfig } from '@x402/fetch';",
    "import { ExactEvmScheme } from '@x402/evm';",
    "import { privateKeyToAccount } from 'viem/accounts';",
    '',
    'const account = privateKeyToAccount(process.env.PRIVATE_KEY); // a Base wallet with a little USDC',
    'const pay = wrapFetchWithPaymentFromConfig(fetch, {',
    "  schemes: [{ network: 'eip155:8453', client: new ExactEvmScheme(account) }],",
    '});',
    ...(call.method === 'GET' ? [`const res = await pay(${url});`] : [
      `const res = await pay(${url}, {`,
      "  method: 'POST', headers: { 'content-type': 'application/json' },",
      `  body: JSON.stringify(${JSON.stringify(call.body)}),`,
      '});']),
    'console.log(await res.text());',
  ].join('\n');
}
export const PLAIN_REFUND = 'If the call fails after you paid, you get the payment back on chain within about 10 minutes, unless the API itself took our payment for the call.';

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
