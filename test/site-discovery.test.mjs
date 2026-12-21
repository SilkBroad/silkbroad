// robots.txt, sitemap.xml and llms.txt for crawlers and agents (site/discovery.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_REGISTRY_PUBLIC_KEY, headMeta, llmsTxt, mcpRegistryAuth, plainSummary, robotsTxt, sitemapFiles, sitemapXml, SITE_ORIGIN } from '../site/discovery.mjs';
import { readFileSync } from 'node:fs';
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

test('remote MCP search server is advertised in llms.txt, and server.json matches the registry copy', async () => {
  const { REMOTE_MCP_URL, REMOTE_MCP_ADD, serverJson } = await import('../site/catalog-core.js');
  const { readFileSync } = await import('node:fs');
  const txt = llmsTxt([]);
  assert.ok(txt.includes(REMOTE_MCP_URL) && txt.includes(REMOTE_MCP_ADD) && txt.includes(`${SITE_ORIGIN}/server.json`));
  const sj = serverJson();
  assert.deepEqual(JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')), sj);
  assert.match(sj.name, /^com\.silkbroad\/[a-z0-9-]+$/);
  assert.ok(sj.description.length <= 100);
  assert.deepEqual(sj.remotes, [{ type: 'streamable-http', url: REMOTE_MCP_URL }]);
  assert.ok(readFileSync(new URL('../README.md', import.meta.url), 'utf8').includes(REMOTE_MCP_ADD));
});

test('MCP Registry domain auth record is a well-formed MCPv1 ed25519 key', () => {
  const rec = mcpRegistryAuth();
  assert.match(rec, /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/]{43}=\n$/);
  assert.equal(Buffer.from(MCP_REGISTRY_PUBLIC_KEY, 'base64').length, 32);
});

test('large sitemaps are split behind a sitemap index', () => {
  const files = sitemapFiles(['', 'a.html', 'b.html'], { max: 2 });
  assert.deepEqual(Object.keys(files).sort(), ['sitemap.xml', 'sitemaps/1.xml', 'sitemaps/2.xml']);
  assert.match(files['sitemap.xml'], /<sitemapindex [^>]*>\n  <sitemap><loc>https:\/\/silkbroad.com\/sitemaps\/1.xml<\/loc><\/sitemap>/);
  assert.ok(files['sitemaps/2.xml'].includes('<loc>https://silkbroad.com/b.html</loc>'));
  assert.ok(!files['sitemaps/1.xml'].includes('b.html'));
});

test('head tags give each page a canonical URL, description and link preview', () => {
  const head = headMeta({ title: 'A "b" · SilkBroad', description: 'x < y & z', path: 'docs/cli.html' });
  assert.ok(head.includes(`<link rel="canonical" href="${SITE_ORIGIN}/docs/cli.html">`));
  assert.ok(head.includes(`<meta property="og:url" content="${SITE_ORIGIN}/docs/cli.html">`));
  assert.ok(head.includes('<meta property="og:title" content="A &quot;b&quot; · SilkBroad">'));
  assert.ok(head.includes('<meta name="description" content="x &lt; y &amp; z">'));
  assert.ok(head.includes('<meta name="twitter:card" content="summary">'));
});

test('docs descriptions come from the first real paragraph, cut at a word', () => {
  assert.equal(plainSummary('<p>Short.</p><p>SilkBroad is an <a href="x">open</a> market where agents buy &amp; sell services.</p>'),
    'SilkBroad is an open market where agents buy & sell services.');
  const long = plainSummary(`<p>${'word '.repeat(60)}</p>`, 50);
  assert.ok(long.length <= 50 && long.endsWith('...') && !long.includes('wor...'), long);
  assert.equal(plainSummary('<h1>Only a heading</h1>'), '');
});

test('landing page describes the x402 catalog and offers a catalog search box to search engines', () => {
  const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  assert.match(html, /<title>[^<]*x402[^<]*<\/title>/);
  assert.ok(html.includes(`<link rel="canonical" href="${SITE_ORIGIN}/">`));
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  const site = ld['@graph'].find(n => n['@type'] === 'WebSite');
  assert.equal(site.potentialAction.target.urlTemplate, `${SITE_ORIGIN}/catalog.html?q={search_term_string}`);
});
