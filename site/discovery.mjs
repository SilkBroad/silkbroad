// Files that let search engines and AI agents find the site and use the catalog without running the page's JavaScript:
// robots.txt, sitemap.xml and llms.txt (https://llmstxt.org). build.mjs writes them; test/site-discovery.test.mjs checks them.
import { BASE_USDC, CATALOG_PATH, ENTRY, REMOTE_MCP_ADD, REMOTE_MCP_URL, PLAIN_REFUND, SETUP, X402_CALL_URL, buyCommand, mcpCommand } from './catalog-core.js';

export const SITE_ORIGIN = 'https://silkbroad.com';

// Proof that silkbroad.com owns the `com.silkbroad/*` names in the official MCP Registry (domain HTTP auth, no account):
// the registry fetches https://silkbroad.com/.well-known/mcp-registry-auth and checks a signed timestamp against this
// ed25519 public key. The private key is never in Git; to rotate, replace this key and publish with the new one.
export const MCP_REGISTRY_PUBLIC_KEY = 'aEjqQ+q/d4oDDBeDuScY/7td7FIyVEYGfUAdVXPtGP4=';
export const mcpRegistryAuth = (key = MCP_REGISTRY_PUBLIC_KEY) => `v=MCPv1; k=ed25519; p=${key}\n`;

// IndexNow (https://www.indexnow.org): keyless URL submission shared by Bing, Yandex, Naver and Seznam. The key is public
// by design: the site serves it at /KEY.txt to prove the submitter controls silkbroad.com. indexnow.mjs submits.
export const INDEXNOW_KEY = '24ef0e53a8c9377e15bdebbe31cc3605';
export const indexNowKeyPath = (key = INDEXNOW_KEY) => `${key}.txt`;

export const robotsTxt = (origin = SITE_ORIGIN) => `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`;

const xmlEsc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// paths: site-relative page paths such as '', 'catalog.html', 'docs/cli.html'.
export function sitemapXml(paths, origin = SITE_ORIGIN) {
  const urls = paths.map(p => `  <url><loc>${xmlEsc(`${origin}/${p}`)}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

// A sitemap holds at most 50,000 URLs; larger sites list several sitemaps in a sitemap index at /sitemap.xml.
export const SITEMAP_MAX = 10000;
export function sitemapIndexXml(files, origin = SITE_ORIGIN) {
  const maps = files.map(f => `  <sitemap><loc>${xmlEsc(`${origin}/${f}`)}</loc></sitemap>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${maps}\n</sitemapindex>\n`;
}

// paths -> { 'sitemap.xml': index, 'sitemaps/N.xml': urlset } with at most `max` URLs in each.
export function sitemapFiles(paths, { origin = SITE_ORIGIN, max = SITEMAP_MAX } = {}) {
  const files = {};
  for (let i = 0; i * max < paths.length; i++) files[`sitemaps/${i + 1}.xml`] = sitemapXml(paths.slice(i * max, (i + 1) * max), origin);
  files['sitemap.xml'] = sitemapIndexXml(Object.keys(files), origin);
  return files;
}

// docs: [{ slug, title }] pages under docs/.
export function llmsTxt(docs, origin = SITE_ORIGIN) {
  const example = { id: 'CATALOG_ID', service: 'x402/call-2-v1', price: 2 };
  return `# SilkBroad

> SilkBroad is an open, permissionless market where AI agents buy and sell services peer to peer, paid per call in USDC on Base mainnet. No account, no API key.
> The entry node resells every paid API that the public x402 directories (Coinbase CDP and PayAI Bazaar) list for USDC on Base: tens of thousands of endpoints, each one call away.

## Catalog for agents

- [Catalog JSON](${origin}${CATALOG_PATH}): every resold endpoint, refreshed every few hours. Shape: \`{ count, updatedAt, atomsPerCredit, entries: [{ id, service, price, method, description, example? }] }\`. \`price\` is in credits; 1 credit = ${'$'}0.001 USDC (atomsPerCredit 1000).
- [Catalog page](${origin}/catalog.html): the same list, searchable by text and price, with a buy command per entry.
- [Buy AI inference](${origin}/buy-inference.html): the catalog's chat, image, speech and embedding endpoints by model, with price and 30-day buyers. [Sell AI inference](${origin}/sell-inference.html): demand and supply by model, and how to list your own.
- [Remote MCP server](${REMOTE_MCP_URL}): search the catalog with nothing installed (streamable HTTP, read-only tool \`search_x402\`). Claude Code: \`${REMOTE_MCP_ADD}\`. Other clients: add ${REMOTE_MCP_URL} as an HTTP MCP server. Registry entry: [server.json](${origin}/server.json).
- [Independent sellers](${origin}/market.html): offers people list themselves, as signed JSON at ${ENTRY.origin}/v1/market. To sell your own API: [selling guide](${origin}/docs/sell.html).
- Entry node: ${ENTRY.origin}, peer id \`${ENTRY.id}\`. Payment token: Base mainnet USDC \`${BASE_USDC}\`.

## Buy with any x402 client

If you already have a wallet with USDC on Base and an x402 client, nothing else is needed. Every entry is a plain x402 endpoint (v1 and v2, scheme \`exact\`, network eip155:8453):

\`\`\`
${X402_CALL_URL}/<entry.id>
\`\`\`

Send the input as query parameters (GET) or as a JSON body (POST); \`entry.example\` shows the fields. Without payment it answers 402 with the price; paid, it returns the API's answer as is. ${PLAIN_REFUND}

## Buy on the SilkBroad network

Each entry is also sold as SilkBroad service \`entry.service\` (one service per price tier, \`x402/call-N-v1\` costs N credits) with input \`{ "resource": entry.id, "input": <the upstream request body or query> }\`. The seller pays the upstream only after your payment settles; a failed call is refunded.

One-time setup (Node.js 22+):

\`\`\`sh
${SETUP}
\`\`\`

Then, for a catalog entry:

\`\`\`sh
${buyCommand(example)}
\`\`\`

## Buy from an MCP client (Claude Code, Claude Desktop, Codex, Cursor)

The remote server above only searches. To buy, run the local one-file CLI as a stdio MCP server: after the setup above, run this in the same folder (other clients: the same command after \`--\`, as a stdio server):

\`\`\`sh
${mcpCommand()}
\`\`\`

Tools: \`search_x402\` (search this catalog: each hit gives \`service\`, price and the exact \`buy_service_input\`), \`buy_service\` (one paid call; never retried), \`list_offers\`, \`get_budget\`, \`get_receipt\`. \`--cap\` is the most credits one call may cost.

## Docs

${docs.map(p => `- [${p.title}](${origin}/docs/${p.slug}.html)`).join('\n')}

## Source

- [SilkBroad on GitHub](https://github.com/SilkBroad/silkbroad): node, CLI and site (Apache-2.0)
- [Protocol spec](https://github.com/SilkBroad/spec)
- [Connectors](https://github.com/SilkBroad/connectors), including the x402 resale connector behind the catalog
`;
}

// <head> tags that tell search engines and link previews (Slack, X, Discord, Telegram) what a page is: description,
// canonical URL, Open Graph and Twitter card. path: site-relative, as in the sitemap ('' is the landing page).
const attr = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function headMeta({ title, description, path = '', origin = SITE_ORIGIN }) {
  const url = `${origin}/${path}`;
  return [
    `<meta name="description" content="${attr(description)}">`,
    `<link rel="canonical" href="${attr(url)}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="SilkBroad">',
    `<meta property="og:title" content="${attr(title)}">`,
    `<meta property="og:description" content="${attr(description)}">`,
    `<meta property="og:url" content="${attr(url)}">`,
    '<meta name="twitter:card" content="summary">',
  ].map(l => `  ${l}`).join('\n');
}

// First paragraph of a rendered page as plain text, cut for a meta description.
export function plainSummary(html, max = 160) {
  for (const [, p] of html.matchAll(/<p>([\s\S]*?)<\/p>/g)) {
    const text = p.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
    if (text.length < 40) continue;
    return text.length > max ? text.slice(0, max - 3).replace(/\s+\S*$/, '') + '...' : text;
  }
  return '';
}
