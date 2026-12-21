// robots.txt, sitemap.xml and llms.txt for crawlers and agents (site/discovery.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { llmsTxt, robotsTxt, sitemapXml, SITE_ORIGIN } from '../site/discovery.mjs';
import { BASE_USDC, CATALOG_PATH, ENTRY } from '../site/catalog-core.js';

test('robots.txt allows crawling and names the sitemap', () => {
  assert.equal(robotsTxt(), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`);
});

test('sitemap.xml lists absolute, escaped page URLs', () => {
  const xml = sitemapXml(['', 'catalog.html', 'docs/a&b.html']);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
  assert.equal(xml.match(/<url>/g).length, 3);
  assert.ok(xml.includes(`<loc>${SITE_ORIGIN}/</loc>`));
  assert.ok(xml.includes(`<loc>${SITE_ORIGIN}/catalog.html</loc>`));
  assert.ok(xml.includes(`<loc>${SITE_ORIGIN}/docs/a&amp;b.html</loc>`));
});

test('llms.txt points agents at the catalog JSON, the entry node and a buy command', () => {
  const txt = llmsTxt([{ slug: 'cli', title: 'CLI and protocol' }]);
  assert.match(txt, /^# SilkBroad\n\n> /);
  assert.ok(txt.includes(`(${SITE_ORIGIN}${CATALOG_PATH})`));
  assert.ok(txt.includes(ENTRY.id) && txt.includes(ENTRY.origin) && txt.includes(BASE_USDC));
  assert.ok(txt.includes('--service x402/call-2-v1 --cap 2'));
  assert.ok(txt.includes('curl -fsSLO https://silkbroad.com/silkbroad.mjs'));
  assert.ok(!txt.includes('git clone'));
  assert.ok(txt.includes('claude mcp add silkbroad -- node "$PWD/silkbroad.mjs" mcp') && txt.includes('search_x402'));
  assert.ok(!txt.includes('--node '));
  assert.ok(txt.includes(`- [CLI and protocol](${SITE_ORIGIN}/docs/cli.html)`));
  assert.doesNotMatch(txt, /kami4ka|0xb10d/i);
});
