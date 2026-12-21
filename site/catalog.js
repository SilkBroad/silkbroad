// Catalog page: loads the live resale catalog from this origin and searches it in the browser.
import { CATALOG_PATH, SETUP, buyCommand, mcpCommand, search, usd } from './catalog-core.js';

const $ = id => document.getElementById(id);
const PAGE = 50;
let catalog = null, matches = [], shown = 0;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function card(e) {
  const apc = catalog.atomsPerCredit ?? 1000;
  const el = document.createElement('article');
  el.className = 'card cat-item';
  el.innerHTML = `
    <div class="cat-head"><b class="cat-price">${usd(e.price, apc)}</b><code>${esc(e.service)}</code>${e.method ? `<span class="cat-method">${esc(e.method)}</span>` : ''}</div>
    <p>${esc(e.description || '(no description)')}</p>
    <p class="cat-id"><code>${esc(e.id)}</code></p>
    <details><summary>Buy one call</summary><pre></pre><button class="btn btn-ghost btn-sm" type="button">Copy</button></details>`;
  el.querySelector('pre').textContent = buyCommand(e, { atomsPerCredit: apc });
  const btn = el.querySelector('button');
  btn.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(el.querySelector('pre').textContent); btn.textContent = 'Copied'; }
    catch { btn.textContent = 'Select to copy'; }
    setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
  });
  return el;
}

function more() {
  const list = $('cat-list');
  for (const e of matches.slice(shown, shown + PAGE)) list.append(card(e));
  shown = Math.min(shown + PAGE, matches.length);
  $('cat-more').hidden = shown >= matches.length;
}

function update() {
  const q = $('cat-q').value;
  const maxPrice = Number($('cat-max').value) || Infinity;
  matches = search(catalog.entries, { q, maxPrice });
  shown = 0;
  $('cat-list').replaceChildren();
  $('cat-count').textContent = `${matches.length.toLocaleString()} of ${catalog.entries.length.toLocaleString()} endpoints`;
  const url = new URL(location.href);
  if (q) url.searchParams.set('q', q); else url.searchParams.delete('q');
  history.replaceState(null, '', url);
  more();
}

$('cat-setup').textContent = SETUP;
$('cat-mcp').textContent = mcpCommand();
$('cat-q').value = new URLSearchParams(location.search).get('q') ?? '';
try {
  const res = await fetch(CATALOG_PATH, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  catalog = await res.json();
  if (!Array.isArray(catalog.entries)) throw new Error('no entries');
  $('cat-updated').textContent = catalog.updatedAt ? `Catalog refreshed ${new Date(catalog.updatedAt).toLocaleString()}.` : '';
  let timer;
  $('cat-q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 150); });
  $('cat-max').addEventListener('change', update);
  $('cat-more').addEventListener('click', more);
  update();
} catch (err) {
  $('cat-count').textContent = `The catalog could not be loaded (${err.message}). It is served by the entry node at ${CATALOG_PATH}.`;
}
