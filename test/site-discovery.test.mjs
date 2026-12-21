// robots.txt, sitemap.xml and llms.txt for crawlers and agents (site/discovery.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_REGISTRY_PUBLIC_KEY, llmsTxt, mcpRegistryAuth, robotsTxt, sitemapFiles, sitemapXml, SITE_ORIGIN } from '../site/discovery.mjs';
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
