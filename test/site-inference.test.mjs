// Buyer and seller inference pages (site/inference-core.mjs, site/inference-pages.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inferenceKind, inferenceMarket, modelFamily } from '../site/inference-core.mjs';
import { SELL_CONFIG, SELL_EXAMPLE, SELL_SERVE, buyPage, landingInference, sellPage } from '../site/inference-pages.mjs';
import httpApi from '../examples/connectors/http-api.mjs';

const messages = [{ role: 'user', content: 'Hi' }];
const chat = (id, description, more = {}) => ({ id: id.padStart(16, '0'), service: 'x402/call-3-v1', price: 3, method: 'POST', description, example: { messages }, seller: 'aaaaaaaa', ...more });
const entries = [
  chat('1', 'Chat completions via Telnyx Inference (deepseek-ai/DeepSeek-V4.1-Flash)', { buyers: 36, calls: 2798, example: { model: 'deepseek-ai/DeepSeek-V4.1-Flash', messages } }),
  chat('2', 'OpenAI-compatible chat completions for hundreds of models (DeepSeek, Kimi, GLM)', { buyers: 14, calls: 298, seller: 'bbbbbbbb', price: 2 }),
  chat('3', 'GLM 5.3 chat <script>alert(1)</script>', { price: 9 }),
  chat('4', 'Generate an image from a text prompt with FLUX.1', { example: { prompt: 'a fox' }, price: 11, seller: 'cccccccc' }),
  chat('5', 'Web page to clean, LLM-ready markdown', { example: { url: 'https://example.com' }, buyers: 24, calls: 463 }),
];
const chrome = { header: '<header></header>', footer: '<footer></footer>' };
const page = (make, list = entries, more = {}) => make({ market: inferenceMarket(list), catalog: { atomsPerCredit: 1000, updatedAt: '2026-12-25T20:00:00Z' }, only: null, chrome, ...more });

test('kinds: model calls count, tools that only mention models do not', () => {
  const kind = (description, example) => inferenceKind({ description, example });
  assert.equal(kind('Pay per call', { messages }), 'chat');
  assert.equal(kind('AI chat completions API - pay per request with USDC on Base'), 'chat');
  assert.equal(kind('Text to speech (TTS) with 28 voices', { text: 'hi' }), 'audio');
  assert.equal(kind('Text embeddings: bge-small-en-v1.5 (384 dimensions)', { input: 'hi' }), 'embeddings');
  assert.equal(kind('AI image generation API - pay per image'), 'image');
  for (const no of ['Fetch a URL and return LLM-ready markdown', 'LLM API price comparison: token prices per 1M tokens', 'Audits robots.txt for GPTBot and ClaudeBot',
    'Full transcript of any YouTube video', 'Search product images on Google', 'Deprecated. OpenAI-compatible chat completions', '']) assert.equal(kind(no), '', no);
});

test('families: one named model, not gateways; gpt-oss is not GPT', () => {
  const family = (description, model) => modelFamily({ description, example: { model, messages } });
  assert.equal(family('openai/gpt-oss-120b: chat and summarize', 'gpt-oss-120b'), 'gpt-oss');
  assert.equal(family('Chat completion', 'openai/gpt-6-luna'), 'gpt');
  assert.equal(family('Chat completions across 100+ models', 'glm-5.3'), '');
  assert.equal(family('Claude, GPT-6 and Gemini in one API', 'gpt-6-luna'), '');
  assert.equal(family('Chat with LlamaIndex docs'), '');
});

test('the market adds up endpoints, sellers, buyers and calls', () => {
  const m = inferenceMarket(entries);
  assert.deepEqual([m.total.endpoints, m.total.used, m.total.sellers, m.total.buyers, m.total.calls, m.total.from], [4, 2, 3, 50, 3096, 2]);
  assert.deepEqual(m.families.map(f => [f.slug, f.calls]), [['deepseek', 2798], ['glm', null]]);
  assert.equal(m.gateways.endpoints, 1);
  assert.deepEqual(m.busiest.map(e => e.calls), [2798, 298]);
  assert.equal(inferenceMarket([entries[4]]), null);
});

test('pages show the numbers, say they are not our sales, and escape upstream text', () => {
  for (const html of [page(buyPage), page(sellPage)]) {
    assert.match(html, /3,096/);
    assert.match(html, /not sales on SilkBroad/);
    assert.ok(!html.includes('<script>alert'));
    assert.ok(!/NaN|undefined|Infinity/.test(html));
  }
  assert.match(page(buyPage), /x402-resale\/call\/0000000000000001/);
  assert.match(page(buyPage, entries, { only: new Set() }), /catalog\.html\?q=0000000000000001/);
});

test('a catalog without calls or sellers, and no catalog at all, still give whole pages', () => {
  const old = entries.map(({ calls, seller, ...e }) => e);
  for (const make of [buyPage, sellPage, landingInference]) {
    for (const html of [page(make, old), make({ market: null, catalog: null, only: null, chrome })]) assert.ok(!/NaN|undefined|Infinity|null/.test(html));
  }
});

test('the seller setup is one the HTTP connector accepts, and its example is a valid call', () => {
  const connector = httpApi(JSON.parse(SELL_CONFIG));
  assert.equal(connector.validate(SELL_EXAMPLE), 'POST');
  assert.ok(!JSON.stringify(SELL_EXAMPLE).includes("'"), 'the example sits in single quotes');
  assert.ok(SELL_SERVE.includes('--announce entry'));
});

test('the landing page leads to both pages', () => {
  const html = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  assert.match(html, /<!-- inference-market -->/);
  for (const p of ['buy', 'sell']) assert.match(html, new RegExp(`btn-primary" href="${p}-inference\\.html"`));
});
