// IndexNow submission of the sitemap (site/indexnow.mjs) and the key file the site serves (site/discovery.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INDEXNOW_KEY, SITE_ORIGIN, indexNowKeyPath, sitemapXml } from '../site/discovery.mjs';
import { INDEXNOW_ENDPOINT, indexNowPayload, sitemapUrls, submit } from '../site/indexnow.mjs';

test('the IndexNow key is 32 hex characters served at /KEY.txt', () => {
  assert.match(INDEXNOW_KEY, /^[0-9a-f]{32}$/);
  assert.equal(indexNowKeyPath(), `${INDEXNOW_KEY}.txt`);
});

test('sitemap URLs are read back, unescaped, own host only', () => {
  const xml = sitemapXml(['', 'catalog.html', 'docs/a&b.html']).replace('</urlset>', '  <url><loc>https://evil.example/x</loc></url>\n</urlset>');
  assert.deepEqual(sitemapUrls(xml), [`${SITE_ORIGIN}/`, `${SITE_ORIGIN}/catalog.html`, `${SITE_ORIGIN}/docs/a&b.html`]);
});

test('payload names host, key and key location', () => {
  assert.deepEqual(indexNowPayload([`${SITE_ORIGIN}/`]), { host: 'silkbroad.com', key: INDEXNOW_KEY,
    keyLocation: `${SITE_ORIGIN}/${INDEXNOW_KEY}.txt`, urlList: [`${SITE_ORIGIN}/`] });
  assert.throws(() => indexNowPayload([]), /no URLs/);
});

function fakeFetch({ keyLiveAfter = 0, status = 202, buildLiveAfter = 0 } = {}) {
  const calls = [];
  let keyChecks = 0, buildChecks = 0;
  const f = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith(`/${INDEXNOW_KEY}.txt`)) return new Response(keyChecks++ >= keyLiveAfter ? INDEXNOW_KEY + '\n' : 'not found', { status: keyChecks > keyLiveAfter ? 200 : 404 });
    if (url.endsWith('/build.txt')) return new Response(buildChecks++ >= buildLiveAfter ? 'new\n' : 'old\n');
    if (url.endsWith('/sitemap.xml')) return new Response(sitemapXml(['', 'catalog.html']));
    if (url === INDEXNOW_ENDPOINT) return new Response('', { status });
    return new Response('', { status: 404 });
  };
  return { f, calls };
}

test('submit waits for the live key, then posts the sitemap URLs', async () => {
  const { f, calls } = fakeFetch({ keyLiveAfter: 2 });
  let slept = 0;
  const out = await submit({ fetch: f, waitMinutes: 10, sleep: async () => { slept++; }, log: () => {} });
  assert.equal(out.status, 202);
  assert.equal(slept, 2);
  const post = calls.find(c => c.url === INDEXNOW_ENDPOINT);
  assert.equal(post.init.method, 'POST');
  assert.deepEqual(JSON.parse(post.init.body).urlList, [`${SITE_ORIGIN}/`, `${SITE_ORIGIN}/catalog.html`]);
});

test('submit fails when the key never goes live or IndexNow refuses', async () => {
  await assert.rejects(submit({ fetch: fakeFetch({ keyLiveAfter: 99 }).f, waitMinutes: 0, sleep: async () => {}, log: () => {} }), /does not serve/);
  await assert.rejects(submit({ fetch: fakeFetch({ status: 403 }).f, log: () => {} }), /HTTP 403/);
});

test('submit waits until the live site serves the new build', async () => {
  const { f } = fakeFetch({ buildLiveAfter: 3 });
  let slept = 0;
  const out = await submit({ fetch: f, build: 'new', waitMinutes: 10, sleep: async () => { slept++; }, log: () => {} });
  assert.equal(out.status, 202);
  assert.equal(slept, 3);
  await assert.rejects(submit({ fetch: fakeFetch({ buildLiveAfter: 99 }).f, build: 'new', waitMinutes: 0, sleep: async () => {}, log: () => {} }), /does not name build new/);
});
