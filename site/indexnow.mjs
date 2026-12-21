#!/usr/bin/env node
// Submits every page in the live sitemap to IndexNow (Bing, Yandex, Naver, Seznam), keyless: the live site serves
// the key at /KEY.txt (discovery.mjs). The `site` workflow runs this after publishing a new site image; it first waits
// until the rolled-out site serves the key, since the search engines fetch it to check the submission.
//   node site/indexnow.mjs [--origin https://silkbroad.com] [--wait-minutes 25] [--dry-run]
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { INDEXNOW_KEY, SITE_ORIGIN, indexNowKeyPath } from './discovery.mjs';

export const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

// Page URLs from a sitemap, only those on the site's own host (IndexNow rejects other hosts).
export function sitemapUrls(xml, origin = SITE_ORIGIN) {
  const host = new URL(origin).host;
  const unescape = s => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e]));
  return [...String(xml).matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => unescape(m[1].trim()))
    .filter(u => { try { return new URL(u).host === host; } catch { return false; } });
}

export function indexNowPayload(urls, { origin = SITE_ORIGIN, key = INDEXNOW_KEY } = {}) {
  if (!urls.length) throw new Error('no URLs to submit');
  if (urls.length > 10000) throw new Error('IndexNow takes at most 10,000 URLs per request');
  return { host: new URL(origin).host, key, keyLocation: `${origin}/${indexNowKeyPath(key)}`, urlList: urls };
}

async function liveText(url, expected, fetchImpl) {
  try {
    const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    return res.ok && (await res.text()).trim() === expected;
  } catch { return false; }
}

// Every page URL in the live sitemap; follows a sitemap index (<sitemapindex>) one level down, own host only.
export async function liveSitemapUrls(origin, fetchImpl) {
  const read = async url => {
    const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
    return res.text();
  };
  const xml = await read(`${origin}/sitemap.xml`);
  if (!/<sitemapindex[\s>]/.test(xml)) return sitemapUrls(xml, origin);
  const urls = [];
  for (const map of sitemapUrls(xml, origin)) urls.push(...sitemapUrls(await read(map), origin));
  return urls;
}

// Item pages (/api/<id>.html) are many and rarely change, so they are submitted only when new; every other page is
// resubmitted on each rollout.
const ITEM_PAGE = /\/api\/[0-9a-f]{16}\.html$/;
export const toSubmit = (now, before) => now.filter(u => !ITEM_PAGE.test(u) || !before.has(u));

// build: when set, also wait until the live site's /build.txt names this build (the commit the image was built from),
// so the sitemap submitted is the new one and not the one still being served. With build, the sitemap still live
// before the rollout tells which item pages are new.
export async function submit({ origin = SITE_ORIGIN, key = INDEXNOW_KEY, build, waitMinutes = 0, dryRun = false,
  fetch: fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console.log } = {}) {
  const deadline = Date.now() + waitMinutes * 60_000;
  let before = new Set();
  if (build && !(await liveText(`${origin}/build.txt`, build, fetchImpl))) {
    before = new Set(await liveSitemapUrls(origin, fetchImpl).catch(() => []));
  }
  while (!(await liveText(`${origin}/${indexNowKeyPath(key)}`, key, fetchImpl))) {
    if (Date.now() >= deadline) throw new Error(`${origin}/${indexNowKeyPath(key)} does not serve the IndexNow key`);
    log('waiting for the site to serve the IndexNow key');
    await sleep(30_000);
  }
  while (build && !(await liveText(`${origin}/build.txt`, build, fetchImpl))) {
    if (Date.now() >= deadline) throw new Error(`${origin}/build.txt does not name build ${build}`);
    log(`waiting for build ${build} to go live`);
    await sleep(30_000);
  }
  const all = await liveSitemapUrls(origin, fetchImpl);
  const urls = toSubmit(all, before);
  log(`submitting ${urls.length} of ${all.length} sitemap URLs to IndexNow`);
  let status = null;
  const payloads = [];
  for (let i = 0; i < urls.length; i += 10000) {
    const payload = indexNowPayload(urls.slice(i, i + 10000), { origin, key });
    payloads.push(payload);
    if (dryRun) continue;
    const res = await fetchImpl(INDEXNOW_ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(60_000) });
    const text = (await res.text()).slice(0, 500);
    log(`IndexNow answered HTTP ${res.status} for ${payload.urlList.length} URLs${text ? ': ' + text : ''}`);
    // 200 OK and 202 Accepted (key check pending) both mean the submission was taken.
    if (res.status !== 200 && res.status !== 202) throw new Error('IndexNow refused the submission: HTTP ' + res.status);
    status = res.status;
  }
  return { status, payload: payloads[0], payloads };
}

const main = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (main) {
  const { values: o } = parseArgs({ options: { origin: { type: 'string' }, build: { type: 'string' }, 'wait-minutes': { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  try {
    await submit({ origin: o.origin?.replace(/\/$/, '') ?? SITE_ORIGIN, build: o.build, waitMinutes: Number(o['wait-minutes'] ?? 0), dryRun: !!o['dry-run'] });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
