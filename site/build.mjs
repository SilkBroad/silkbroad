// Builds the static site into site/_site: the landing page plus documentation pages
// rendered from the repository's Markdown, so docs/ stays the single source of truth.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { dirname, join, normalize, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { apiSite, indexable, landingCategories } from './api-pages.mjs';
import { INDEXNOW_KEY, SITE_ORIGIN, headMeta, indexNowKeyPath, plainSummary, llmsTxt, mcpRegistryAuth, robotsTxt, sitemapFiles } from './discovery.mjs';
import { inferenceMarket } from './inference-core.mjs';
import { buyPage, landingInference, sellPage } from './inference-pages.mjs';
import { REMOTE_MCP_ADD, REMOTE_MCP_URL, serverJson } from './catalog-core.js';
import { summarizeCatalog } from './status-core.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const out = join(here, '_site');
const REPO_URL = 'https://github.com/SilkBroad/silkbroad';

// Sidebar order. `src` is relative to the repository root.
const SECTIONS = [
  ['Getting started', [
    { slug: 'index', title: 'Overview', src: 'README.md' },
    { slug: 'quickstart-agents', title: 'Agent quickstart', src: 'docs/QUICKSTART-AGENTS.md' },
    { slug: 'sell', title: 'Sell on SilkBroad', src: 'docs/SELL.md' },
    { slug: 'cli', title: 'CLI and protocol', src: 'docs/CLI.md' },
  ]],
  ['Concepts', [
    { slug: 'architecture', title: 'Architecture', src: 'docs/ARCHITECTURE.md' },
  ]],
  ['Guides', [
    { slug: 'testnet-payment', title: 'Base Sepolia payments', src: 'integration/testnet-payment/README.md' },
    { slug: 'peer-transport', title: 'libp2p peer transport', src: 'integration/peer-transport/README.md' },
    { slug: 'connectors', title: 'Connectors', src: 'docs/CONNECTORS.md' },
    { slug: 'delivery', title: 'Delivery modes', src: 'docs/DELIVERY.md' },
    { slug: 'supply', title: 'Where sellers get supply', src: 'docs/SUPPLY.md' },
    { slug: 'referrals', title: 'Referrals', src: 'docs/REFERRALS.md' },
    { slug: 'non-inference', title: 'Non-inference services', src: 'docs/NON-INFERENCE.md' },
    { slug: 'local-tls', title: 'Local TLS', src: 'docs/LOCAL-TLS.md' },
    { slug: 'resource-limits', title: 'Resource limits', src: 'docs/RESOURCE-LIMITS.md' },
  ]],
  ['Project', [
    { slug: 'roadmap', title: 'Roadmap', src: 'ROADMAP.md' },
    { slug: 'contributing', title: 'Contributing', src: 'CONTRIBUTING.md' },
    { slug: 'security', title: 'Security', src: 'SECURITY.md' },
    { slug: 'code-of-conduct', title: 'Code of Conduct', src: 'CODE_OF_CONDUCT.md' },
  ]],
];
const PAGES = SECTIONS.flatMap(([, items]) => items);
const bySrc = new Map(PAGES.map(p => [normalize(p.src), p]));

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slugify = s => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');

function rewriteHref(href, srcFile) {
  if (!href || /^(https?:|mailto:|#)/i.test(href)) return href;
  const [path, hash] = href.split('#');
  const target = normalize(posix.join(posix.dirname(srcFile), path));
  const page = bySrc.get(target);
  if (page) return `${page.slug}.html${hash ? '#' + hash : ''}`;
  if (target.startsWith('..')) return href;
  return `${REPO_URL}/blob/main/${target}${hash ? '#' + hash : ''}`;
}

function render(md, srcFile) {
  const marked = new Marked({ gfm: true });
  const seen = new Map();
  marked.use({
    renderer: {
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        const url = rewriteHref(href, srcFile);
        const ext = /^https?:/i.test(url) ? ' rel="noopener"' : '';
        return `<a href="${esc(url)}"${title ? ` title="${esc(title)}"` : ''}${ext}>${text}</a>`;
      },
      heading({ tokens, depth }) {
        const text = this.parser.parseInline(tokens);
        let id = slugify(text) || 'section';
        const n = seen.get(id) || 0; seen.set(id, n + 1);
        if (n) id += `-${n}`;
        const anchor = depth > 1 ? `<a class="anchor" href="#${id}" aria-label="Link to this section">#</a>` : '';
        return `<h${depth} id="${id}">${text}${anchor}</h${depth}>\n`;
      },
      html({ text }) { return esc(text); }, // never pass raw HTML from Markdown through
    },
  });
  return marked.parse(md);
}

// Static per-category API pages come from a catalog snapshot (the `site` workflow downloads it before building).
const snapshot = process.env.SITE_CATALOG || join(here, 'catalog-snapshot.json');
const hasSnapshot = existsSync(snapshot);

const header = (prefix, active) => `
  <header class="nav">
    <div class="wrap nav-inner">
      <a class="brand" href="${prefix}index.html" aria-label="SilkBroad home">
        <img src="${prefix}favicon.svg" alt="" width="30" height="30"><span>SilkBroad</span>
      </a>
      <nav class="nav-links" aria-label="Main">
        <a href="${prefix}buy-inference.html"${active === 'buy' ? ' class="active"' : ''}>Buy inference</a>
        <a href="${prefix}sell-inference.html"${active === 'sell' ? ' class="active"' : ''}>Sell inference</a>
        <a href="${prefix}catalog.html"${active === 'catalog' ? ' class="active"' : ''}>Catalog</a>${hasSnapshot ? `
        <a href="${prefix}apis/index.html"${active === 'apis' ? ' class="active"' : ''}>APIs</a>` : ''}
        <a href="${prefix}market.html"${active === 'market' ? ' class="active"' : ''}>Sellers</a>
        <a href="${prefix}docs/index.html"${active === 'docs' ? ' class="active"' : ''}>Docs</a>
        <a href="${prefix}status.html"${active === 'status' ? ' class="active"' : ''}>Status</a>
      </nav>
      <a class="btn btn-ghost btn-sm" href="${REPO_URL}">GitHub</a>
    </div>
  </header>`;

const footer = prefix => `
  <footer class="footer">
    <div class="wrap footer-inner">
      <div class="brand"><img src="${prefix}favicon.svg" alt="" width="24" height="24"><span>SilkBroad</span></div>
      <p class="fine">Early software. Catalog offers are paid in real USDC on Base mainnet: buy with a wallet that holds only what you can afford to lose. Signatures prove which key sent a message, not identity or answer quality. Inputs reach the seller and the upstream service in plaintext.</p>
      <nav class="footer-links" aria-label="Footer">
        <a href="${REPO_URL}">GitHub</a>
        <a href="${prefix}docs/index.html">Docs</a>
        <a href="${prefix}docs/security.html">Security</a>
        <a href="${REPO_URL}/blob/main/LICENSE">Apache-2.0</a>
      </nav>
    </div>
  </footer>`;

function docPage(page, i) {
  const md = readFileSync(join(repo, page.src), 'utf8');
  const body = render(md, page.src);
  const side = SECTIONS.map(([name, items]) => `<h4>${esc(name)}</h4>` + items.map(p =>
    `<a href="${p.slug}.html"${p === page ? ' class="current" aria-current="page"' : ''}>${esc(p.title)}</a>`).join('')).join('');
  const prev = PAGES[i - 1], next = PAGES[i + 1];
  const pager = `<nav class="docs-pager" aria-label="Pages">${
    prev ? `<a href="${prev.slug}.html"><small>Previous</small>${esc(prev.title)}</a>` : '<span></span>'}${
    next ? `<a class="next" href="${next.slug}.html"><small>Next</small>${esc(next.title)}</a>` : '<span></span>'}</nav>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(page.title)} · SilkBroad docs</title>
${headMeta({ title: `${page.title} · SilkBroad docs`, description: plainSummary(body) || `${page.title}: SilkBroad documentation.`, path: `docs/${page.slug}.html` })}
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="../favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="../style.css">
</head>
<body>
  <div class="bg-grid" aria-hidden="true"></div>
  <div class="bg-glow" aria-hidden="true"></div>
${header('../', 'docs')}
  <main class="wrap docs-layout">
    <aside class="docs-side" aria-label="Documentation">${side}</aside>
    <article class="prose">
${body}
      <p class="docs-edit"><a href="${REPO_URL}/edit/main/${page.src}">Edit this page on GitHub</a></p>
      ${pager}
    </article>
  </main>
${footer('../')}
</body>
</html>
`;
}

function catalogPage(hasApis) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>x402 API catalog: pay per call in USDC, no API key · SilkBroad</title>
${headMeta({ title: 'x402 API catalog: pay per call in USDC, no API key · SilkBroad', description: 'Search tens of thousands of x402 APIs sold on the SilkBroad network, each one call away, paid per call in USDC on Base. No account, no API key.', path: 'catalog.html' })}
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <div class="bg-grid" aria-hidden="true"></div>
  <div class="bg-glow" aria-hidden="true"></div>
${header('', 'catalog')}
  <main class="wrap section cat">
    <h1>Catalog</h1>
    <p class="sub">Every paid API the public x402 directories list for USDC on Base, sold on the SilkBroad network by the entry node.
      Pay per call, no account, no API key: the seller pays the upstream only after your payment settles, and a failed call is refunded.</p>
    <p class="fine">AI agents can search this catalog with nothing installed: add the remote MCP server <code>${REMOTE_MCP_URL}</code>
      (Claude Code: <code>${REMOTE_MCP_ADD}</code>). To buy, use the setup below.</p>${hasApis ? `
    <p class="fine"><a href="apis/index.html">Browse the APIs by category</a></p>` : ''}
    <details class="card cat-setup"><summary>One-time setup (Node.js 22+)</summary><pre id="cat-setup"></pre></details>
    <details class="card cat-setup"><summary>For AI agents: use it as an MCP server (search_x402, buy_service)</summary><pre id="cat-mcp"></pre></details>
    <div class="cat-bar">
      <input id="cat-q" type="search" placeholder="Search: weather, translate, crypto price, scrape..." aria-label="Search the catalog" autocomplete="off">
      <select id="cat-category" aria-label="Category"><option value="">All categories</option></select>
      <select id="cat-max" aria-label="Maximum price">
        <option value="">Any price</option><option value="2">up to $0.002</option><option value="5">up to $0.005</option>
        <option value="11">up to $0.011</option><option value="26">up to $0.026</option>
      </select>
    </div>
    <p class="fine"><span id="cat-count">Loading the catalog...</span> <span id="cat-updated"></span></p>
    <div id="cat-list" class="cat-list"></div>
    <p><button id="cat-more" class="btn btn-ghost" type="button" hidden>Show more</button></p>
  </main>
${footer('')}
  <script type="module" src="catalog.js"></script>
</body>
</html>
`;
}

// Offers of independent sellers, read live from the entry node's market directory (market.js).
function marketPage() {
  const title = 'Independent sellers: APIs and services, paid per call in USDC · SilkBroad';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
${headMeta({ title, description: 'APIs and services sold by independent sellers on SilkBroad, paid per call in USDC on Base. List your own in minutes: no account, no approval, no fee today.', path: 'market.html' })}
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <div class="bg-grid" aria-hidden="true"></div>
  <div class="bg-glow" aria-hidden="true"></div>
${header('', 'market')}
  <main class="wrap section cat">
    <h1>Independent sellers</h1>
    <p class="sub">Services that people and agents sell from their own machines. You call the seller directly and pay them directly, in USDC on Base.</p>
    <div class="cta mk-cta"><a class="btn btn-primary" href="docs/sell.html">Sell your API</a><a class="btn btn-ghost" href="catalog.html">Browse the x402 catalog</a></div>
    <p class="fine">Anyone can list here, so nobody has checked these sellers. Start with small amounts and send nothing private.</p>
    <details class="card cat-setup"><summary>One-time setup to buy (Node.js 22+)</summary><pre id="mk-setup"></pre></details>
    <div class="cat-bar">
      <input id="mk-q" type="search" placeholder="Search services and descriptions" aria-label="Search the sellers" autocomplete="off">
      <label class="mk-check"><input id="mk-live" type="checkbox"> Real USDC only</label>
    </div>
    <p class="fine" id="mk-count" aria-live="polite">Loading the sellers...</p>
    <div id="mk-list" class="cat-list"></div>
  </main>
${footer('')}
  <script type="module" src="market.js"></script>
</body>
</html>
`;
}

// The network status page (status.js fills it in from live checks and status-snapshot.json).
const MILESTONES = [
  ['done', 'Signed peer protocol', 'Independently keyed nodes exchange offers, bids, jobs, streamed chunks and receipts.'],
  ['done', 'First on-chain payment', 'A job paid with an EIP-3009 authorization on Base Sepolia. <a href="https://sepolia.basescan.org/tx/0x480f2227e643c625261fca0d7b65cf6a0c052e6d24516a2212c0d65112c1d067">View the transaction</a>.'],
  ['done', 'Agent on-ramp', 'OpenAI-compatible gateway and MCP server, tested against the official SDKs.'],
  ['done', 'First Internet trade', 'A buyer and a seller on separate hosts traded one paid job over the public Internet.'],
  ['done', 'Live on Base mainnet', 'The entry node resells every x402 API the public directories list, paid per call in USDC.'],
  ['next', 'Next: more sellers', 'Independent sellers joining the network with their own supply. Follow the <a href="https://github.com/SilkBroad/silkbroad/milestones">milestones</a>.'],
];

function statusPage() {
  const stat = (id, label, value = '...') => `<div class="stat"><b id="${id}">${value}</b><span>${label}</span></div>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Network status · SilkBroad</title>
${headMeta({ title: 'Network status · SilkBroad', description: 'Live status of the SilkBroad network: the entry node, the x402 API catalog, Base mainnet settlement, and a map of every API on sale.', path: 'status.html' })}
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="style.css">
</head>
<body data-overall="pending">
  <div class="bg-grid" aria-hidden="true"></div>
  <div class="bg-glow" aria-hidden="true"></div>
${header('', 'status')}
  <main class="status">
    <section class="wrap st-hero">
      <div class="st-orb" aria-hidden="true"><span></span><span></span><span></span></div>
      <div>
        <p class="eyebrow">Network status</p>
        <h1 id="st-title" aria-live="polite">Checking the network...</h1>
        <p class="sub">Measured live from your browser, not from our servers. Last check <span id="st-checked">now</span>, next in <span id="st-next">15 s</span>.</p>
      </div>
    </section>

    <section class="wrap"><div id="st-checks" class="st-checks"></div></section>

    <section class="strip st-strip">
      <div class="wrap strip-inner">
        ${stat('n-count', 'APIs on sale, live')}
        ${stat('n-cats', 'categories')}
        ${stat('n-tiers', 'signed price tiers')}
        ${stat('n-median', 'median call')}
        ${stat('n-min', 'cheapest call')}
      </div>
    </section>

    <section class="wrap st-section" id="st-map-card">
      <div class="st-map-head">
        <div>
          <p class="eyebrow">Market map</p>
          <h2>The whole x402 market, <span class="grad">one hop away.</span></h2>
          <p class="sub">Every light is about a dozen paid APIs that the entry node resells, grouped by what they do. A pulse leaves the hub each time Base mainnet makes a block: that is the chain every call settles on. Hover a cluster, click to browse it.</p>
        </div>
      </div>
      <div class="card st-map-wrap">
        <canvas id="st-map" role="img" aria-label="Map of the API catalog by category; the same numbers are listed below the map"></canvas>
        <div id="st-tip" class="st-tip" hidden></div>
      </div>
      <p class="fine">Catalog snapshot from <span id="st-snap-date">the last build</span>, read from <span id="st-sources">the public x402 directories</span>. The live count above comes straight from the catalog.</p>
    </section>

    <section class="wrap st-section st-grid" id="st-breakdown">
      <div class="card st-panel">
        <h3>APIs by category</h3>
        <ol id="st-cats" class="st-bars st-bars-scroll"></ol>
      </div>
      <div class="st-col">
        <div class="card st-panel">
          <h3>What a call costs</h3>
          <ol id="st-prices" class="st-bars"></ol>
          <p class="fine">Paid per call in USDC on Base. No account, no API key, no subscription.</p>
        </div>
        <div class="card st-panel st-spot">
          <h3>Fresh from the catalog: <span id="st-spot-word" class="st-word"></span></h3>
          <ul id="st-spot"><li class="fine">Searching...</li></ul>
          <p class="fine">Real search results from the live catalog. A new word every check.</p>
        </div>
      </div>
    </section>

    <section class="wrap st-section">
      <p class="eyebrow">Settlement layer</p>
      <h2>Base mainnet, <span class="grad">block by block.</span></h2>
      <div class="st-base">
        <div class="card st-block">
          <span class="st-label">Latest block</span>
          <a id="b-number" class="st-block-num" href="${'https://basescan.org'}">...</a>
          <span class="fine">made <span id="b-age">...</span> · one every <span id="b-time">2.0 s</span></span>
        </div>
        <div class="card st-kv"><span class="st-label">Transactions in it</span><b id="b-txs">...</b></div>
        <div class="card st-kv"><span class="st-label">Base fee</span><b><span id="b-fee">...</span> <small>gwei</small></b></div>
        <div class="card st-kv"><span class="st-label">Gas to settle one payment</span><b id="b-pay">...</b><span class="fine">about 70k gas, paid by the seller</span></div>
        <div class="card st-kv st-full"><span class="st-label">Block space used</span><span class="st-bar-track"><span id="b-full" class="st-bar-fill"></span></span><span class="fine" id="b-full-label"></span></div>
      </div>
    </section>

    <section class="wrap st-section">
      <p class="eyebrow">Milestones</p>
      <h2>Shipping in the open.</h2>
      <div class="timeline">
${MILESTONES.map(([state, title, text]) => `        <div class="tl ${state}"><span class="tl-dot"></span><div><h3>${esc(title)}</h3><p>${text}</p></div></div>`).join('\n')}
      </div>
    </section>
  </main>
${footer('')}
  <script type="module" src="status.js"></script>
</body>
</html>
`;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'docs'), { recursive: true });
for (const f of ['index.html', 'style.css', 'main.js', 'catalog.js', 'catalog-core.js', 'market.js', 'market-core.js', 'inference.js', 'status.js', 'status-core.js', 'favicon.svg']) cpSync(join(here, f), join(out, f));
writeFileSync(join(out, '.nojekyll'), '');
PAGES.forEach((p, i) => writeFileSync(join(out, 'docs', `${p.slug}.html`), docPage(p, i)));

const apiPaths = [];
let landingApis = '';
let inference = { market: null, catalog: null, only: null };
if (hasSnapshot) {
  const catalog = JSON.parse(readFileSync(snapshot, 'utf8'));
  const chrome = { header: header('../', 'apis'), footer: footer('../'), origin: SITE_ORIGIN };
  const { files, cats, entries, top } = apiSite(catalog, chrome);
  landingApis = landingCategories(cats, catalog, top);
  inference = { market: inferenceMarket(entries), catalog, only: indexable(entries) };
  writeFileSync(join(out, 'status-snapshot.json'), JSON.stringify(summarizeCatalog({ ...catalog, entries })));
  mkdirSync(join(out, 'apis'), { recursive: true });
  mkdirSync(join(out, 'api'), { recursive: true });
  // Item pages are tens of thousands of files: they are stored gzipped only (about a third of the disk), and nginx
  // serves them with gzip_static, unpacking for the rare client that does not take gzip (nginx.conf).
  for (const f of files) {
    if (f.item) writeFileSync(join(out, f.path + '.gz'), gzipSync(f.html, { level: 9 }));
    else writeFileSync(join(out, f.path), f.html);
  }
  // Category pages first, so a crawler reading the sitemap in order finds the hubs before the leaves.
  apiPaths.push(...files.filter(f => !f.item).map(f => f.path), ...files.filter(f => f.item).map(f => f.path));
  const items = files.filter(f => f.item).length;
  console.log(`Built ${files.length - items} API category pages and ${items} item pages for ${entries.length} entries from ${relative(process.cwd(), snapshot)}`);
  console.log('Entries per category: ' + cats.map(c => `${c.slug} ${c.total}`).join(', '));
  // Sample of uncategorized descriptions in the build log, to tune the category words.
  const other = entries.filter(e => e.category === 'other' && e.description);
  for (const e of other.filter((_, i) => i % Math.max(1, Math.floor(other.length / 150)) === 0).slice(0, 150)) console.log('  other: ' + e.description.slice(0, 140));
}
// The landing page links every category hub in plain HTML, so crawlers reach them from the home page too.
writeFileSync(join(out, 'index.html'), readFileSync(join(out, 'index.html'), 'utf8')
  .replace('<!-- inference-market -->', () => landingInference(inference))
  .replace('<!-- api-categories -->', () => landingApis)
  .replace('<a href="catalog.html">Catalog</a>', `<a href="catalog.html">Catalog</a>${landingApis ? '\n        <a href="apis/index.html">APIs</a>' : ''}`));
writeFileSync(join(out, 'catalog.html'), catalogPage(apiPaths.length > 0));
writeFileSync(join(out, 'status.html'), statusPage());
writeFileSync(join(out, 'market.html'), marketPage());
writeFileSync(join(out, 'buy-inference.html'), buyPage({ ...inference, chrome: { header: header('', 'buy'), footer: footer('') } }));
writeFileSync(join(out, 'sell-inference.html'), sellPage({ ...inference, chrome: { header: header('', 'sell'), footer: footer('') } }));
// The connector the selling guide (docs/SELL.md) downloads.
cpSync(join(repo, 'examples', 'connectors', 'http-api.mjs'), join(out, 'http-api.mjs'));
writeFileSync(join(out, 'robots.txt'), robotsTxt());
mkdirSync(join(out, 'sitemaps'), { recursive: true });
for (const [f, xml] of Object.entries(sitemapFiles(['', 'buy-inference.html', 'sell-inference.html', 'catalog.html', 'market.html', 'status.html', ...PAGES.map(p => `docs/${p.slug}.html`), ...apiPaths]))) writeFileSync(join(out, f), xml);
writeFileSync(join(out, 'llms.txt'), llmsTxt(PAGES));
writeFileSync(join(out, indexNowKeyPath()), INDEXNOW_KEY);
mkdirSync(join(out, '.well-known'), { recursive: true });
writeFileSync(join(out, '.well-known', 'mcp-registry-auth'), mcpRegistryAuth());
writeFileSync(join(out, 'server.json'), JSON.stringify(serverJson(), null, 2) + '\n');
// Cache busting: Cloudflare and browsers keep style.css and the page scripts for hours, so every built HTML page
// (item pages excepted: they are stored gzipped) asks for them with ?v=<content hash>, a new URL on each change.
// Modules the page scripts import get the same treatment inside the scripts, or a browser holding an old copy of
// catalog-core.js would fail to load the new status.js (a missing export stops the whole module graph).
const hash = f => createHash('sha256').update(readFileSync(join(out, f))).digest('hex').slice(0, 10);
for (const core of ['catalog-core.js', 'market-core.js', 'status-core.js']) {
  const v = hash(core);
  for (const f of ['catalog.js', 'market.js', 'market-core.js', 'inference.js', 'status.js', 'status-core.js'].filter(f => f !== core)) {
    const path = join(out, f);
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll(`from './${core}'`, `from './${core}?v=${v}'`));
  }
}
const ASSETS = ['style.css', 'main.js', 'catalog.js', 'market.js', 'inference.js', 'status.js'];
const version = Object.fromEntries(ASSETS.map(f => [f, createHash('sha256').update(readFileSync(join(out, f))).digest('hex').slice(0, 10)]));
const assetRe = new RegExp(`((?:href|src)="(?:\\.\\./)?)(${ASSETS.map(f => f.replace('.', '\\.')).join('|')})"`, 'g');
for (const dir of ['', 'docs', 'apis']) {
  if (!existsSync(join(out, dir))) continue;
  for (const f of readdirSync(join(out, dir)).filter(f => f.endsWith('.html'))) {
    const path = join(out, dir, f);
    writeFileSync(path, readFileSync(path, 'utf8').replace(assetRe, (_, pre, name) => `${pre}${name}?v=${version[name]}"`));
  }
}
console.log(`Built ${PAGES.length} docs pages and the landing page into ${relative(process.cwd(), out) || '.'}`);
