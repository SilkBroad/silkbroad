// Visit totals counted by the site's nginx (site/visits.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import visits from '../site/visits.js';

const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const counters = request => visits.counters({ method: 'GET', status: 200, uri: '/', host: 'silkbroad.com', agent: BROWSER,
  referer: '', fetchMode: 'navigate', ...request });

test('a person is counted by page and, when arriving, by where they came from', () => {
  assert.deepEqual(counters({}), ['home person', 'visit from-direct']);
  assert.deepEqual(counters({ uri: '/api/0123456789abcdef.html', referer: 'https://www.bing.com/' }), ['api-page person', 'visit from-search']);
  assert.deepEqual(counters({ uri: '/apis/weather.html', referer: 'https://chatgpt.com/c/1' }), ['category person', 'visit from-ai']);
  assert.deepEqual(counters({ uri: '/site/docs/cli.html', referer: 'https://github.com/x' }), ['docs person', 'visit from-other-site']);
  assert.deepEqual(counters({ uri: '/sell-inference.html', referer: 'https://silkbroad.com/' }), ['sell-inference person']);
  assert.deepEqual(counters({ uri: '/catalog.html', referer: 'https://silkbroad.com/' }), ['catalog person']);
});

test('crawlers, tools and our own probes are not people', () => {
  const agent = (agent, fetchMode = '') => counters({ uri: '/silkbroad.mjs', agent, fetchMode });
  assert.deepEqual(agent('curl/8.5.0'), ['cli-download tool']);
  assert.deepEqual(agent(''), ['cli-download tool']);
  assert.deepEqual(agent(BROWSER), ['cli-download tool']);
  assert.deepEqual(agent('silkbroad-probe'), ['cli-download own-probe']);
  assert.deepEqual(agent('Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)'), ['cli-download search-bot']);
  assert.deepEqual(agent('Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)', 'navigate'), ['cli-download ai-bot']);
});

test('assets, unknown paths and failed requests are not counted', () => {
  for (const request of [{ uri: '/style.css' }, { uri: '/wp-login.php' }, { status: 404 }, { status: 302 }, { method: 'HEAD' }]) {
    assert.deepEqual(counters(request), []);
  }
});

test('the report opens only with the private key', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sealed = await visits.seal('{"a":1}', publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
  const key = privateDecrypt({ key: privateKey, oaepHash: 'sha1' }, Buffer.from(sealed.key, 'base64'));
  const data = Buffer.from(sealed.data, 'base64');
  const aes = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64')).setAuthTag(data.subarray(-16));
  assert.equal(Buffer.concat([aes.update(data.subarray(0, -16)), aes.final()]).toString(), '{"a":1}');
});
