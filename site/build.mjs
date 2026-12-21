// Builds the static site into site/_site: the landing page plus documentation pages
// rendered from the repository's Markdown, so docs/ stays the single source of truth.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join, normalize, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { apiSite } from './api-pages.mjs';
import { INDEXNOW_KEY, SITE_ORIGIN, indexNowKeyPath, llmsTxt, mcpRegistryAuth, robotsTxt, sitemapFiles } from './discovery.mjs';
import { REMOTE_MCP_ADD, REMOTE_MCP_URL, serverJson } from './catalog-core.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const out = join(here, '_site');
const REPO_URL = 'https://github.com/SilkBroad/silkbroad';

// Sidebar order. `src` is relative to the repository root.
const SECTIONS = [
  ['Getting started', [
    { slug: 'index', title: 'Overview', src: 'README.md' },
    { slug: 'quickstart-agents', title: 'Agent quickstart', src: 'docs/QUICKSTART-AGENTS.md' },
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

const header = (prefix, active) => `
  <header class="nav">
    <div class="wrap nav-inner">
      <a class="brand" href="${prefix}index.html" aria-label="SilkBroad home">
        <img src="${prefix}favicon.svg" alt="" width="30" height="30"><span>SilkBroad</span>
      </a>
      <nav class="nav-links" aria-label="Main">
        <a href="${prefix}index.html#how">How it works</a>
        <a href="${prefix}index.html#features">Features</a>
        <a href="${prefix}catalog.html"${active === 'catalog' ? ' class="active"' : ''}>Catalog</a>
        <a href="${prefix}docs/index.html"${active === 'docs' ? ' class="active"' : ''}>Docs</a>
        <a href="${prefix}index.html#status">Status</a>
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
  <title>Catalog · SilkBroad</title>
  <meta name="description" content="Search tens of thousands of x402 APIs sold on the SilkBroad network, each one call away, paid per call in USDC on Base.">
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

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'docs'), { recursive: true });
for (const f of ['index.html', 'style.css', 'main.js', 'catalog.js', 'catalog-core.js', 'favicon.svg']) cpSync(join(here, f), join(out, f));
writeFileSync(join(out, '.nojekyll'), '');
PAGES.forEach((p, i) => writeFileSync(join(out, 'docs', `${p.slug}.html`), docPage(p, i)));

// Static per-category API pages from a catalog snapshot (the `site` workflow downloads it before building).
const snapshot = process.env.SITE_CATALOG || join(here, 'catalog-snapshot.json');
const apiPaths = [];
if (existsSync(snapshot)) {
  const catalog = JSON.parse(readFileSync(snapshot, 'utf8'));
  const chrome = { header: header('../', 'catalog'), footer: footer('../'), origin: SITE_ORIGIN };
  const { files, cats, entries } = apiSite(catalog, chrome);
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
writeFileSync(join(out, 'catalog.html'), catalogPage(apiPaths.length > 0));
writeFileSync(join(out, 'robots.txt'), robotsTxt());
mkdirSync(join(out, 'sitemaps'), { recursive: true });
for (const [f, xml] of Object.entries(sitemapFiles(['', 'catalog.html', ...PAGES.map(p => `docs/${p.slug}.html`), ...apiPaths]))) writeFileSync(join(out, f), xml);
writeFileSync(join(out, 'llms.txt'), llmsTxt(PAGES));
writeFileSync(join(out, indexNowKeyPath()), INDEXNOW_KEY);
mkdirSync(join(out, '.well-known'), { recursive: true });
writeFileSync(join(out, '.well-known', 'mcp-registry-auth'), mcpRegistryAuth());
writeFileSync(join(out, 'server.json'), JSON.stringify(serverJson(), null, 2) + '\n');
console.log(`Built ${PAGES.length} docs pages and the landing page into ${relative(process.cwd(), out) || '.'}`);
