// Sellers page: live offers from the entry node's market directory, read by the visitor's browser.
import { SETUP } from './catalog-core.js';
import { MARKET_URL, marketBuyCommand, marketRows, perLabel, priceLabel, searchRows } from './market-core.js';

const $ = id => document.getElementById(id);
const el = (tag, className, text) => { const e = document.createElement(tag); if (className) e.className = className; if (text !== undefined) e.textContent = text; return e; };
let rows = [];

// Every string in a card is written by a stranger: textContent only.
function card(r) {
  const item = el('article', 'card cat-item'), head = el('div', 'cat-head');
  head.append(el('b', 'cat-price', priceLabel(r)), el('span', 'cat-method', perLabel(r)), el('code', '', r.service));
  item.append(head, el('p', '', r.description || 'The seller gave no description.'), el('p', 'cat-id', `Seller ${r.seller} at ${r.host}`));
  const command = marketBuyCommand(r);
  if (command) {
    const box = el('details'), copy = el('button', 'btn btn-ghost btn-sm', 'Copy');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(command); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select to copy'; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
    });
    box.append(el('summary', '', 'Buy one call'), el('pre', '', command), copy);
    item.append(box);
  }
  return item;
}
function update() {
  const found = searchRows(rows, { q: $('mk-q').value, live: $('mk-live').checked });
  $('mk-list').replaceChildren(...found.slice(0, 200).map(card));
  const sellers = new Set(found.map(r => r.seller)).size;
  $('mk-count').textContent = found.length ? `${found.length} ${found.length === 1 ? 'offer' : 'offers'} from ${sellers} ${sellers === 1 ? 'seller' : 'sellers'}`
    : rows.length ? 'No offer matches.' : 'No independent seller is online right now. Yours can be the first.';
}

$('mk-setup').textContent = SETUP;
try {
  const res = await fetch(MARKET_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  rows = marketRows(await res.json());
  $('mk-q').addEventListener('input', update);
  $('mk-live').addEventListener('change', update);
  update();
} catch (error) {
  $('mk-count').textContent = `The seller list could not be loaded (${error.message}). Try again in a minute.`;
}
