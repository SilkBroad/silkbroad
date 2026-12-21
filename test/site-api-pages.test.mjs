// Static API category pages (site/api-pages.mjs): topic matching, ordering, escaping and links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PER_PAGE, TOPICS, indexPageHtml, topicMatcher, topicPageHtml, topicPages } from '../site/api-pages.mjs';

const catalog = {
  count: 5, updatedAt: '2026-12-21T08:00:00Z', atomsPerCredit: 1000,
  entries: [
    { id: 'w2', service: 'x402/call-5-v1', price: 5, method: 'GET', description: 'Weather forecast for a city' },
    { id: 'w1', service: 'x402/call-2-v1', price: 2, method: 'GET', description: '7-day <b>forecast</b> & alerts', example: { city: 'Kyiv' } },
    { id: 'm1', service: 'x402/call-2-v1', price: 2, method: 'POST', description: 'Render a bitmap' },
    { id: 'n1', service: 'x402/call-2-v1', price: 2, method: 'GET', description: '' },
    { id: 'g1', service: 'x402/call-3-v1', price: 3, method: 'GET', description: 'Geocode an address to maps coordinates' },
  ],
};
const chrome = { header: '<header></header>', footer: '<footer></footer>', origin: 'https://silkbroad.com' };

test('topics have unique slugs and match at word starts only', () => {
  assert.equal(new Set(TOPICS.map(t => t.slug)).size, TOPICS.length);
  const geo = topicMatcher(TOPICS.find(t => t.slug === 'geo-maps'));
  assert.ok(geo({ description: 'Geocode an address' }));
  assert.ok(geo({ description: 'Static maps' }));
  assert.ok(!geo({ description: 'Render a bitmap' }));
});

test('topic pages list described entries cheapest first and drop empty topics', () => {
  const pages = topicPages(catalog);
  const weather = pages.find(p => p.slug === 'weather');
  assert.deepEqual(weather.entries.map(e => e.id), ['w1', 'w2']);
  assert.equal(weather.total, 2);
  assert.ok(pages.every(p => p.total > 0));
  assert.ok(!pages.some(p => p.entries.some(e => e.id === 'n1')), 'entries without a description are skipped');
  const many = { entries: Array.from({ length: MAX_PER_PAGE + 5 }, (_, i) => ({ id: `x${i}`, service: 's', price: 1, description: 'weather' })) };
  const big = topicPages(many).find(p => p.slug === 'weather');
  assert.equal(big.entries.length, MAX_PER_PAGE);
  assert.equal(big.total, MAX_PER_PAGE + 5);
  assert.deepEqual(topicPages({}), []);
});

test('a topic page is plain HTML with escaped upstream text and a working buy command', () => {
  const weather = topicPages(catalog).find(p => p.slug === 'weather');
  const html = topicPageHtml(weather, catalog, chrome);
  assert.ok(html.includes('7-day &lt;b&gt;forecast&lt;/b&gt; &amp; alerts'));
  assert.ok(!html.includes('<b>forecast'));
  assert.ok(html.includes('<link rel="canonical" href="https://silkbroad.com/apis/weather.html">'));
  assert.match(html, /--service x402\/call-2-v1 --cap 2 /);
  assert.ok(html.includes('&quot;resource&quot;:&quot;w1&quot;'));
  assert.ok(html.includes('from $0.002 a call'));
  assert.ok(html.includes('2026-12-21'));
  assert.ok(!html.includes('<script'), 'crawlers need no JavaScript');
});

test('the index page links every topic page', () => {
  const pages = topicPages(catalog);
  const html = indexPageHtml(pages, catalog, chrome);
  for (const p of pages) assert.ok(html.includes(`href="${p.slug}.html"`));
  assert.ok(html.includes('5 paid APIs'));
});
