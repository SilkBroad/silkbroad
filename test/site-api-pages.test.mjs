// Static catalog pages (site/api-pages.mjs): categories, paging, item pages, escaping and links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORIES, categorize, itemName, search } from '../site/catalog-core.js';
import { PER_PAGE, apiSite, catalogEntries, categoryPageHtml, categoryPages, indexPageHtml, indexable, itemPageHtml, landingCategories, popular, related }
  from '../site/api-pages.mjs';

const id = n => n.toString(16).padStart(16, '0');
const catalog = {
  count: 6, updatedAt: '2026-12-21T08:00:00Z', atomsPerCredit: 1000,
  entries: [
    { id: id(1), service: 'x402/call-5-v1', price: 5, method: 'GET', description: 'Weather forecast for a city' },
    { id: id(2), service: 'x402/call-2-v1', price: 2, method: 'GET', description: '7-day <b>forecast</b> & weather alerts </script>', example: { city: 'Kyiv' } },
    { id: id(3), service: 'x402/call-2-v1', price: 2, method: 'POST', description: 'Render a bitmap' },
    { id: id(4), service: 'x402/call-2-v1', price: 2, method: 'GET', description: '' },
    { id: id(5), service: 'x402/call-3-v1', price: 3, method: 'GET', description: 'Geocode an address to maps coordinates' },
    { id: id(6), service: 'x402/call-5-v1', price: 5, method: 'GET', description: 'Weather forecast for a city' },
    { id: '../evil', service: 'x402/call-2-v1', price: 2, description: 'bad id' },
  ],
};
const chrome = { header: '<header></header>', footer: '<footer></footer>', origin: 'https://silkbroad.com' };

test('every entry gets exactly one category, by the most matching words', () => {
  assert.equal(new Set(CATEGORIES.map(c => c.slug)).size, CATEGORIES.length);
  assert.equal(categorize({ description: 'Weather forecast by city' }), 'weather');
  assert.equal(categorize({ description: 'Geocode an address' }), 'geo-maps');
  assert.equal(categorize({ description: 'Static maps' }), 'geo-maps');
  assert.equal(categorize({ description: 'Render a bitmap' }), 'other', 'words match at word starts only');
  assert.equal(categorize({ description: '' }), 'other');
  assert.equal(categorize({ description: 'Current conditions', example: { city: 'Kyiv' } }), 'geo-maps', 'example field names count');
  assert.equal(categorize({ description: 'Bitcoin price and market cap' }), 'crypto-prices');
});

test('catalog search filters by category', () => {
  const entries = catalogEntries(catalog);
  assert.deepEqual(search(entries, { category: 'weather' }).map(e => e.id), [id(1), id(2), id(6)]);
  assert.deepEqual(search(catalog.entries, { q: 'forecast', category: 'geo-maps' }), []);
});

test('entries keep the catalog order (most demanded first); ids that cannot be file names are dropped', () => {
  const entries = catalogEntries(catalog);
  assert.ok(!entries.some(e => e.id === '../evil'));
  assert.deepEqual(entries.map(e => e.price), [5, 2, 2, 2, 3, 5]);
  assert.deepEqual(catalogEntries({}), []);
});

test('duplicate and empty descriptions get no page', () => {
  const ok = indexable(catalogEntries(catalog));
  assert.ok(ok.has(id(1)) && ok.has(id(2)));
  assert.ok(!ok.has(id(6)), 'same text as a cheaper/earlier entry');
  assert.ok(!ok.has(id(4)), 'no description');
});

test('category pages split into pages and drop empty categories', () => {
  const many = { entries: Array.from({ length: PER_PAGE + 5 }, (_, i) => ({ id: id(i), service: 's', price: 1, description: 'weather' })) };
  const [weather] = categoryPages(catalogEntries(many));
  assert.equal(weather.slug, 'weather');
  assert.equal(weather.total, PER_PAGE + 5);
  assert.deepEqual(weather.pages.map(p => p.length), [PER_PAGE, 5]);
  const html = categoryPageHtml(weather, 2, many, chrome);
  assert.ok(html.includes('<link rel="canonical" href="https://silkbroad.com/apis/weather-2.html">'));
  assert.ok(html.includes('(page 2 of 2)'));
  assert.ok(html.includes('<a href="../apis/weather.html">1</a> <b>2</b>'));
  assert.ok(categoryPages(catalogEntries(catalog)).every(c => c.total > 0));
});

test('a category page links each entry to its own page and escapes upstream text', () => {
  const weather = categoryPages(catalogEntries(catalog)).find(c => c.slug === 'weather');
  const html = categoryPageHtml(weather, 1, catalog, chrome);
  assert.ok(html.includes('7-day &lt;b&gt;forecast&lt;/b&gt; &amp; weather alerts'));
  assert.ok(!html.includes('<b>forecast'));
  assert.ok(html.includes(`href="../api/${id(2)}.html"`));
  assert.ok(html.includes('from $0.002 a call'));
  assert.ok(html.includes('"@type":"BreadcrumbList"'));
  assert.ok(!html.includes('<script type="module"'), 'crawlers need no JavaScript');
});

test('an item page has its name, price, input, buy command, structured data and related links', () => {
  const entries = catalogEntries(catalog);
  const weather = categoryPages(entries).find(c => c.slug === 'weather');
  const e = entries.find(x => x.id === id(2));
  const html = itemPageHtml(e, weather, catalog, chrome);
  assert.ok(html.includes(`https://silkbroad.com/x402-resale/call/${e.id}`), 'the plain x402 URL is on the page');
  assert.ok(html.includes(`<link rel="canonical" href="https://silkbroad.com/api/${id(2)}.html">`));
  assert.ok(html.includes('<title>7-day &lt;b&gt;forecast&lt;/b&gt; &amp; weather alerts &lt;/script&gt; · $0.002/call x402 API · SilkBroad</title>'));
  assert.match(html, /--service x402\/call-2-v1 --cap 2 /);
  assert.ok(html.includes('&quot;city&quot;: &quot;Kyiv&quot;'));
  assert.ok(html.includes('"@type":"WebAPI"') && html.includes('"price":"0.002"'));
  assert.ok(!html.includes('</script>"') && html.includes('\\u003c/script>'), 'upstream text cannot close the JSON-LD script');
  assert.ok(html.includes(`href="../api/${id(1)}.html"`), 'related entries');
  const only = indexable(entries);
  assert.ok(!itemPageHtml(e, weather, catalog, { ...chrome, only }).includes(`api/${id(6)}.html`), 'no links to entries without a page');
  assert.ok(categoryPageHtml(weather, 1, catalog, { ...chrome, only }).includes(`href="../catalog.html?q=${id(6)}"`));
});

test('related entries are neighbours in the category, not the entry itself', () => {
  const many = { entries: Array.from({ length: 20 }, (_, i) => ({ id: id(i), service: 's', price: 1, description: `weather ${i}` })) };
  const [weather] = categoryPages(catalogEntries(many));
  const rel = related(weather.pages[0][10], weather);
  assert.equal(rel.length, 8);
  assert.ok(!rel.some(e => e.id === id(10)));
});

test('item names are the first sentence, cut near 70 characters', () => {
  assert.equal(itemName({ id: 'a', description: 'Get the BTC price. Updated every minute.' }), 'Get the BTC price');
  assert.ok(itemName({ id: 'a', description: 'word '.repeat(40) }).length <= 73);
  assert.equal(itemName({ id: 'abc', description: '' }), 'x402 endpoint abc');
});

test('the index page links every category; apiSite writes index, category and item pages', () => {
  const { files, cats } = apiSite(catalog, chrome);
  const html = indexPageHtml(cats, catalog, chrome);
  for (const c of cats) assert.ok(html.includes(`href="${c.slug}.html"`));
  assert.ok(html.includes('6 paid APIs'));
  const paths = files.map(f => f.path);
  assert.equal(paths[0], 'apis/index.html');
  assert.ok(paths.includes('apis/weather.html') && paths.includes('apis/other.html'));
  assert.equal(files.filter(f => f.item).length, 4, 'pages only for entries with a distinct description');
  assert.ok(paths.every(p => /^apis?\/[a-z0-9-]+\.html$/.test(p)));
  assert.ok(!paths.includes(`api/${id(6)}.html`) && !paths.includes(`api/${id(4)}.html`));
});

test('the landing page section links every category hub, biggest first', () => {
  const cats = categoryPages(catalogEntries(catalog));
  const html = landingCategories(cats, catalog);
  const links = [...html.matchAll(/<li><a href="apis\/([a-z0-9-]+)\.html">/g)].map(m => m[1]);
  assert.deepEqual(new Set(links), new Set(cats.map(c => c.slug)));
  assert.equal(links[0], 'weather', 'largest category first');
  assert.match(html, /6 pay-per-call APIs/);
  assert.equal(landingCategories([], catalog), '');
});

test('buyers are shown where known, and the home page leads with the most used API of each category', () => {
  const used = { ...catalog, entries: [
    { id: id(20), service: 's', price: 6, method: 'GET', description: 'Health check ping for the hospital', buyers: 900 },
    { id: id(25), service: 's', price: 2, method: 'GET', description: 'Weather gateway health probe for x402 settlement checks', buyers: 1500 },
    { id: id(21), service: 's', price: 6, method: 'GET', description: 'Weather <i>forecast</i> by city name', buyers: 1200 },
    { id: id(22), service: 's', price: 2, method: 'GET', description: 'Weather forecast by coordinates', buyers: 50 },
    { id: id(23), service: 's', price: 2, method: 'GET', description: 'Translate any text', buyers: 4 },
    { id: id(24), service: 's', price: 2, method: 'GET', description: 'Geocode an address' },
  ] };
  const { files, cats, entries, top } = apiSite(used, chrome);
  assert.deepEqual(top.map(e => e.id), [id(21)], 'no payment tests, few buyers or second picks of a category');
  assert.deepEqual(popular(cats, entries, new Set()), [], 'only entries that have a page');
  const html = landingCategories(cats, used, top);
  assert.match(html, /What agents already pay for/);
  assert.ok(html.includes(`href="api/${id(21)}.html"`) && html.includes('$0.006 a call, 1,200 buyers in 30 days') && !html.includes('<i>'));
  assert.ok(!landingCategories(cats, used).includes('What agents already pay for'));
  const page = path => files.find(f => f.path === path).html;
  assert.ok(page('apis/weather.html').includes('1,200 buyers in 30 days') && page('apis/weather.html').includes('from $0.002 a call'));
  assert.ok(page(`api/${id(21)}.html`).includes('1,200 buyers in 30 days at the original API'));
  assert.ok(!page(`api/${id(24)}.html`).includes('buyers in 30 days'));
});

test('the landing page has a slot for the category section', async () => {
  const { readFileSync } = await import('node:fs');
  assert.ok(readFileSync(new URL('../site/index.html', import.meta.url), 'utf8').includes('<!-- api-categories -->'));
});
