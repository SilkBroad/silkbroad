// Static catalog pages, so search engines see the whole catalog without running JavaScript. build.mjs renders them
// from a snapshot of the live catalog (site/catalog-snapshot.json, which the `site` workflow downloads before
// building); without a snapshot there are none. test/site-api-pages.test.mjs checks them.
//   /apis/index.html            every category with its count
//   /apis/<category>[-N].html   one category, PER_PAGE entries a page, each linking to its own page
//   /api/<id>.html              one page per catalog entry: what it does, price, example input, buy command
import { BUYERS_MEANING, CATEGORIES, ITEM_ID, PLAIN_REFUND, buyCommand, buyersNote, categorize, itemName, itemPath, plainCall, usd, x402Snippet } from './catalog-core.js';

export const PER_PAGE = 100;
const RELATED = 8;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// JSON inside <script type="application/ld+json">: no way to close the script element from upstream text.
const ldJson = o => JSON.stringify(o).replace(/</g, '\\u003c');
const n = x => x.toLocaleString('en-US');

// Valid entries in catalog order (the connector lists the most demanded first), each with its category. Entries need a 16-hex id (it becomes a file name).
export function catalogEntries(catalog) {
  return (Array.isArray(catalog?.entries) ? catalog.entries : [])
    .filter(e => e && typeof e.id === 'string' && ITEM_ID.test(e.id) && typeof e.service === 'string'
      && Number.isFinite(e.price))
    .map(e => ({ ...e, category: categorize(e) }));
}

// Entries a search engine should index: they have a description, and the first one with any given description
// (endpoints that repeat one text word for word would be duplicate pages). Only these get a page.
export function indexable(entries) {
  const seen = new Set();
  const out = new Set();
  for (const e of entries) {
    const d = String(e.description ?? '').trim().toLowerCase();
    if (d.length < 12 || seen.has(d)) continue;
    seen.add(d);
    out.add(e.id);
  }
  return out;
}

// Category -> its entries (catalog order) split into pages. Empty categories are dropped.
export function categoryPages(entries, { perPage = PER_PAGE } = {}) {
  return CATEGORIES.map(c => {
    const all = entries.filter(e => e.category === c.slug);
    const pages = [];
    for (let i = 0; i < all.length; i += perPage) pages.push(all.slice(i, i + perPage));
    return { ...c, total: all.length, pages };
  }).filter(c => c.total > 0);
}

export const categoryPath = (slug, page = 1) => `apis/${slug}${page > 1 ? `-${page}` : ''}.html`;

const pageShell = ({ title, description, body, header, footer, canonical, ld = [] }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="${esc(canonical)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="SilkBroad">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${esc(canonical)}">
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="../favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="../style.css">${ld.map(o => `\n  <script type="application/ld+json">${ldJson(o)}</script>`).join('')}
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

const breadcrumbLd = (origin, items) => ({
  '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: `${origin}/${path}` })),
});

// A compact card linking to the entry's own page (pages one folder deep: /apis/ and /api/).
// Entries without a page of their own (see indexable) link to the live catalog search for their id.
const itemCard = (e, apc, only) => `    <article class="card cat-item">
      <div class="cat-head"><b class="cat-price">${usd(e.price, apc)}</b>${e.method ? `<span class="cat-method">${esc(e.method)}</span>` : ''}${buyersNote(e) ? `<span class="cat-method">${buyersNote(e)}</span>` : ''}<a href="../${!only || only.has(e.id) ? itemPath(e) : `catalog.html?q=${e.id}`}">${esc(itemName(e))}</a></div>
      ${e.description ? `<p>${esc(e.description)}</p>` : ''}
    </article>`;

const pager = (cat, page) => {
  if (cat.pages.length < 2) return '';
  const links = cat.pages.map((_, i) => i + 1 === page
    ? `<b>${i + 1}</b>` : `<a href="../${categoryPath(cat.slug, i + 1)}">${i + 1}</a>`);
  return `    <nav class="cat-pager" aria-label="Pages">${links.join(' ')}</nav>`;
};

// One page of a category. header/footer: the site's chrome for pages one folder deep.
export function categoryPageHtml(cat, page, catalog, { header, footer, origin, only }) {
  const apc = catalog.atomsPerCredit ?? 1000;
  const entries = cat.pages[page - 1];
  const cheapest = usd(cat.pages.flat().reduce((min, e) => Math.min(min, e.price), Infinity), apc);
  const lower = cat.title.toLowerCase();
  const pageNote = cat.pages.length > 1 ? ` (page ${page} of ${cat.pages.length})` : '';
  const body = `    <p class="fine"><a href="index.html">All API categories</a></p>
    <h1>${esc(cat.title)} APIs, pay per call${pageNote}</h1>
    <p class="sub">${n(cat.total)} ${esc(lower)} endpoints from the public x402 directories, resold on the SilkBroad network from ${cheapest} a call.
      No account and no API key: pay each call in USDC on Base. The seller pays the upstream only after your payment settles, and a failed call is refunded.</p>
    <p class="fine">Most used first. ${BUYERS_MEANING}</p>
    <p class="fine">Each entry has its own page with the example input and the buy command. AI agents: search all of them with the remote MCP server <code>https://silkbroad.com/mcp</code>. ${snapshotNote(catalog)}</p>
${pager(cat, page)}
    <div class="cat-list">
${entries.map(e => itemCard(e, apc, only)).join('\n')}
    </div>
${pager(cat, page)}
    <p><a class="btn btn-ghost" href="../catalog.html?category=${encodeURIComponent(cat.slug)}">Search ${esc(lower)} in the live catalog</a></p>`;
  return pageShell({
    title: `${cat.title} APIs, pay per call in USDC${pageNote} · SilkBroad`,
    description: `${cat.total} pay-per-call ${lower} APIs, no account or API key: pay each call in USDC on Base through SilkBroad.`,
    canonical: `${origin}/${categoryPath(cat.slug, page)}`,
    ld: [breadcrumbLd(origin, [['APIs', 'apis/index.html'], [cat.title, categoryPath(cat.slug)]])],
    body, header, footer,
  });
}

export function indexPageHtml(cats, catalog, { header, footer, origin }) {
  const list = cats.map(c => `      <li><a href="${c.slug}.html">${esc(c.title)}</a> <span class="fine">${n(c.total)} endpoints</span></li>`).join('\n');
  const count = Number.isFinite(catalog.count) ? catalog.count : (catalog.entries?.length ?? 0);
  const body = `    <h1>Pay-per-call APIs by category</h1>
    <p class="sub">${n(count)} paid APIs from the public x402 directories, sold on the SilkBroad network. No account, no API key: each call is paid in USDC on Base.</p>
    <ul class="cat-topics">
${list}
    </ul>
    <p>Search everything in the <a href="../catalog.html">catalog</a>, or let an AI agent search it with the remote MCP server <code>https://silkbroad.com/mcp</code>.</p>
    <p class="fine">${snapshotNote(catalog)}</p>`;
  return pageShell({
    title: 'Pay-per-call APIs by category · SilkBroad',
    description: 'Browse tens of thousands of x402 APIs by category: weather, crypto prices, web search, scraping, LLMs, images and more, each paid per call in USDC on Base.',
    canonical: `${origin}/apis/index.html`,
    ld: [breadcrumbLd(origin, [['APIs', 'apis/index.html']])],
    body, header, footer,
  });
}

// The most used API of each category, for the home page: only ones with a page, enough buyers and a real job (not a
// payment test). At most POPULAR, in catalog order.
const POPULAR = 12, MIN_BUYERS = 5;
const PAYMENT_TEST = /\b(ping|health[- ](check|probe)|payment[- ]path|payment integration|settlement checks?|execution fee)\b/i;
export function popular(cats, entries, only) {
  const place = new Map(entries.map((e, i) => [e.id, i]));
  return cats.filter(c => c.slug !== 'other')
    .map(c => c.pages.flat().find(e => e.buyers >= MIN_BUYERS && only.has(e.id) && !PAYMENT_TEST.test(e.description)))
    .filter(Boolean).sort((a, b) => place.get(a.id) - place.get(b.id)).slice(0, POPULAR);
}

// Landing page section: every category hub with its count, as plain links (pages at the site root).
export function landingCategories(cats, catalog, top = []) {
  if (!cats.length) return '';
  const count = Number.isFinite(catalog.count) ? catalog.count : cats.reduce((s, c) => s + c.total, 0);
  const list = [...cats].sort((a, b) => b.total - a.total)
    .map(c => `          <li><a href="${categoryPath(c.slug)}">${esc(c.title)} APIs</a> <span class="fine">${n(c.total)}</span></li>`).join('\n');
  return `    <section id="apis" class="section">
      <div class="wrap">
        <p class="eyebrow">On sale now</p>
        <h2>${n(count)} pay-per-call APIs, by category.</h2>
        <p class="sub">Every paid API the public x402 directories list, resold on the SilkBroad network. No account, no API key: each call is paid in USDC on Base.</p>${top.length ? `
        <h3>What agents already pay for</h3>
        <ul class="cat-related">
${top.map(e => `          <li><a href="${itemPath(e)}">${esc(itemName(e))}</a> <span class="fine">${usd(e.price, catalog.atomsPerCredit ?? 1000)} a call, ${buyersNote(e)}</span></li>`).join('\n')}
        </ul>
        <p class="fine">${BUYERS_MEANING}</p>
        <h3>All categories</h3>` : ''}
        <ul class="cat-topics">
${list}
        </ul>
        <p><a class="btn btn-ghost" href="apis/index.html">All categories</a> <a class="btn btn-ghost" href="catalog.html">Search the catalog</a></p>
      </div>
    </section>
`;
}

// Entries near this one in its category (same price band first), for links between item pages.
// only: ids that have a page (indexable ones), so every link works.
export function related(entry, cat, only) {
  const all = only ? cat.pages.flat().filter(e => e.id === entry.id || only.has(e.id)) : cat.pages.flat();
  const i = all.findIndex(e => e.id === entry.id);
  const out = [];
  for (let d = 1; out.length < RELATED && (i - d >= 0 || i + d < all.length); d++) {
    if (i + d < all.length) out.push(all[i + d]);
    if (out.length < RELATED && i - d >= 0) out.push(all[i - d]);
  }
  return out;
}

// One catalog entry's own page.
export function itemPageHtml(entry, cat, catalog, { header, footer, origin, only }) {
  const apc = catalog.atomsPerCredit ?? 1000;
  const price = usd(entry.price, apc);
  const name = itemName(entry);
  const canonical = `${origin}/${itemPath(entry)}`;
  const desc = entry.description
    ? `${entry.description.slice(0, 120)}${entry.description.length > 120 ? '...' : ''} Pay per call: ${price} in USDC on Base, no API key.`
    : `A pay-per-call x402 ${cat.title.toLowerCase()} API: ${price} a call in USDC on Base, no account or API key.`;
  const input = { resource: entry.id, input: entry.example ?? {} };
  const rel = related(entry, cat, only);
  const call = plainCall(entry);
  const body = `    <p class="fine"><a href="../apis/index.html">APIs</a> › <a href="../${categoryPath(cat.slug)}">${esc(cat.title)}</a></p>
    <h1>${esc(name)}</h1>
    <p class="sub">${entry.description ? esc(entry.description) : 'This endpoint has no description in the x402 directories.'}</p>
    <div class="card cat-item">
      <dl class="cat-facts">
        <dt>Price</dt><dd><b class="cat-price">${price}</b> a call, in USDC on Base</dd>
        <dt>Category</dt><dd><a href="../${categoryPath(cat.slug)}">${esc(cat.title)}</a></dd>${buyersNote(entry) ? `
        <dt>Used by</dt><dd>${buyersNote(entry)} at the original API</dd>` : ''}${entry.method ? `
        <dt>Upstream method</dt><dd>${esc(entry.method)}</dd>` : ''}
        <dt>SilkBroad service</dt><dd><code>${esc(entry.service)}</code></dd>
        <dt>Catalog id</dt><dd><code>${esc(entry.id)}</code></dd>
      </dl>
    </div>
    <h2>Call it</h2>
    <p>No account and no API key: the SilkBroad entry node resells this x402 endpoint and you pay each call in USDC on Base.
      The seller pays the upstream only after your payment settles.</p>
    <details class="card cat-setup" open><summary>With any x402 client, nothing of ours to install</summary>
      <p><code>${esc(`${call.method} ${call.url}`)}</code></p>
      <pre>${esc(x402Snippet(entry))}</pre>
      <p class="fine">${esc(PLAIN_REFUND)}</p></details>
    <h3>On the SilkBroad network</h3>
    <p>A signed offer from the entry node, with a signed receipt; a failed call is refunded. Input for this endpoint${entry.example ? ' (the example from its listing)' : ''}:</p>
    <pre>${esc(JSON.stringify(input, null, 2))}</pre>
    <details class="card cat-setup" open><summary>Buy one call from the command line</summary><pre>${esc(buyCommand(entry, { atomsPerCredit: apc }))}</pre>
      <p class="fine">First do the <a href="../catalog.html">one-time setup</a> (one file, Node.js 22+, a Base wallet with a little USDC).</p></details>
    <p class="fine">AI agents: find it with the remote MCP server <code>https://silkbroad.com/mcp</code> (tool <code>search_x402</code>, query <code>${esc(entry.id)}</code>),
      then buy with the local SilkBroad MCP server's <code>buy_service</code>. The description comes from the x402 directories, written by the upstream seller.</p>${rel.length ? `
    <h2>More ${esc(cat.title.toLowerCase())} APIs</h2>
    <ul class="cat-related">
${rel.map(e => `      <li><a href="../${itemPath(e)}">${esc(itemName(e))}</a> <span class="fine">${usd(e.price, apc)}</span></li>`).join('\n')}
    </ul>` : ''}
    <p class="fine">${snapshotNote(catalog)}</p>`;
  return pageShell({
    title: `${name} · ${price}/call x402 API · SilkBroad`,
    description: desc,
    canonical, header, footer, body,
    ld: [
      breadcrumbLd(origin, [['APIs', 'apis/index.html'], [cat.title, categoryPath(cat.slug)], [name, itemPath(entry)]]),
      {
        '@context': 'https://schema.org', '@type': 'WebAPI', name, url: canonical,
        ...(entry.description ? { description: entry.description } : {}),
        category: cat.title,
        provider: { '@type': 'Organization', name: 'SilkBroad', url: origin },
        offers: { '@type': 'Offer', price: (entry.price * apc / 1e6).toFixed(3), priceCurrency: 'USD', url: canonical },
      },
    ],
  });
}

// Everything to write: [{ path, html, item? }] for the index, every category page, and a page for each indexable
// entry (tens of thousands of files; entries without one redirect to the catalog search, see nginx.conf).
export function apiSite(catalog, chrome) {
  const entries = catalogEntries(catalog);
  const cats = categoryPages(entries);
  const only = indexable(entries);
  const opts = { ...chrome, only };
  const files = [{ path: 'apis/index.html', html: indexPageHtml(cats, catalog, chrome) }];
  for (const c of cats) {
    c.pages.forEach((_, i) => files.push({ path: categoryPath(c.slug, i + 1), html: categoryPageHtml(c, i + 1, catalog, opts) }));
    for (const e of c.pages.flat()) {
      if (only.has(e.id)) files.push({ path: itemPath(e), html: itemPageHtml(e, c, catalog, opts), item: true });
    }
  }
  return { files, cats, entries, top: popular(cats, entries, only) };
}
