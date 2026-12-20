import test from 'node:test';
import assert from 'node:assert/strict';
import { plainText, readTerms, TERMS_PATHS } from '../scripts/x402-terms.mjs';

test('plainText strips HTML, keeps link targets', () => {
  const t = plainText('<!doctype html><html><style>x{}</style><p>No <a href="/terms">resale</a> &amp; more</p></html>', 'text/html');
  assert.match(t, /No \[\/terms\] resale & more/);
  assert.doesNotMatch(t, /x\{\}/);
  assert.equal(plainText('  {"a":1} ', 'application/json'), '{"a":1}');
});

test('readTerms reports each path: text on 2xx, status otherwise, errors inline', async () => {
  const seen = [];
  const fetchFn = async url => {
    seen.push(url);
    if (url.endsWith('/terms')) return new Response('<html><body>Resale allowed.</body></html>', { headers: { 'content-type': 'text/html' } });
    if (url.endsWith('/llms.txt')) throw new Error('boom');
    return new Response('nope', { status: 404 });
  };
  const out = await readTerms('example.test', fetchFn);
  assert.equal(seen.length, TERMS_PATHS.length);
  assert.match(out, /## https:\/\/example.test\/terms -> 200\nResale allowed\./);
  assert.match(out, /## https:\/\/example.test\/tos -> 404/);
  assert.match(out, /llms.txt -> error boom/);
});

test('readTerms with a path reads only that URL', async () => {
  const seen = [];
  const out = await readTerms('fac.test/discovery/resources?limit=5', async url => { seen.push(url); return new Response('{"items":[]}'); });
  assert.deepEqual(seen, ['https://fac.test/discovery/resources?limit=5']);
  assert.match(out, /-> 200\n\{"items":\[\]\}/);
});
