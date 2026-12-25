// Buyer and seller inference pages: filters for the built-in endpoint table, copy buttons, and live offers of
// independent sellers. The page works without this script; only the live offers need it.
import { MARKET_URL, marketRows, perLabel, priceLabel } from './market-core.js';

const $ = id => document.getElementById(id);
const el = (tag, className, text) => { const e = document.createElement(tag); if (className) e.className = className; if (text !== undefined) e.textContent = text; return e; };

for (const button of document.querySelectorAll('[data-copy]')) button.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($(button.dataset.copy).textContent); button.textContent = 'Copied'; } catch { button.textContent = 'Select to copy'; }
  setTimeout(() => { button.textContent = 'Copy'; }, 1600);
});

const PAGE = 40;
if ($('inf-list')) {
  const rows = [...$('inf-list').tBodies[0].rows].map(row => ({ row, text: row.textContent.toLowerCase() }));
  let limit = PAGE;
  const update = () => {
    const words = $('inf-q').value.toLowerCase().split(/\s+/).filter(Boolean), kind = $('inf-kind').value, family = $('inf-family').value;
    let found = 0;
    for (const { row, text } of rows) {
      const match = (!kind || row.dataset.kind === kind) && (!family || row.dataset.family === family) && words.every(w => text.includes(w));
      if (match) found++;
      row.hidden = !match || found > limit;
    }
    $('inf-count').textContent = found ? `${found.toLocaleString('en-US')} ${found === 1 ? 'endpoint' : 'endpoints'}` : 'No endpoint matches. Try another model or fewer words.';
    $('inf-more').hidden = found <= limit;
  };
  const reset = () => { limit = PAGE; update(); };
  $('inf-q').addEventListener('input', reset);
  $('inf-kind').addEventListener('change', reset);
  $('inf-family').addEventListener('change', reset);
  $('inf-more').addEventListener('click', () => { limit += 100; update(); });
  for (const a of document.querySelectorAll('a[data-family]')) a.addEventListener('click', () => {
    $('inf-q').value = ''; $('inf-kind').value = ''; $('inf-family').value = a.dataset.family;
    reset();
  });
  update();
}

// An offer counts as inference by its service name; its other words are the seller's and only shown, as text.
const INFERENCE = /^(inference|llm|chat|embeddings?|image|images|speech|audio|tts|transcription)\//;
try {
  const res = await fetch(MARKET_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const offers = marketRows(await res.json()).filter(r => r.kind === 'live' && INFERENCE.test(r.service));
  const sellers = new Set(offers.map(r => r.seller)).size;
  $('inf-direct').textContent = offers.length ? `${sellers} independent ${sellers === 1 ? 'seller is' : 'sellers are'} online. You pay them directly; nobody has checked them, so start small.`
    : 'No independent seller of inference is online right now. The first one gets this place to itself.';
  $('inf-direct-list').replaceChildren(...offers.slice(0, 50).map(r => {
    const item = el('article', 'card cat-item'), head = el('div', 'cat-head');
    head.append(el('b', 'cat-price', priceLabel(r)), el('span', 'cat-method', perLabel(r)), el('code', '', r.service));
    item.append(head, el('p', '', r.description || 'The seller gave no description.'));
    return item;
  }));
  if (offers.length) { const a = el('a', '', 'How to buy from them'); a.href = 'market.html'; $('inf-direct-list').append(a); }
} catch {
  $('inf-direct').textContent = 'The list of independent sellers could not be loaded. Try again in a minute.';
}
