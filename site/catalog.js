// Catalog page: loads the live resale catalog from this origin and searches it in the browser.
import { CATALOG_PATH, CATEGORIES, PLAIN_REFUND, SETUP, buyCommand, buyersNote, categorize, categoryOf, itemPath, mcpCommand, plainCall, search, usd, x402Snippet } from './catalog-core.js';

const $ = id => document.getElementById(id);
const PAGE = 50;
let catalog = null, matches = [], shown = 0;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function card(e) {
  const apc = catalog.atomsPerCredit ?? 1000;
  const el = document.createElement('article');
  el.className = 'card cat-item';
  el.innerHTML = `
    <div class="cat-head"><b class="cat-price">${usd(e.price, apc)}</b><code>${esc(e.service)}</code>${e.method ? `<span class="cat-method">${esc(e.method)}</span>` : ''}${buyersNote(e) ? `<span class="cat-method">${buyersNote(e)}</span>` : ''}<a class="cat-tag" href="?category=${esc(e.category)}">${esc(categoryOf(e.category).title)}</a></div>
    <p>${esc(e.description || '(no description)')}</p>
    <p class="cat-id"><a href="${esc(itemPath(e))}"><code>${esc(e.id)}</code></a></p>
    <details><summary>Buy with any x402 client</summary><p class="cat-id"><code></code></p><pre></pre><button class="btn btn-ghost btn-sm" type="button">Copy</button><p class="fine">${esc(PLAIN_REFUND)}</p></details>
    <details><summary>Buy with the SilkBroad CLI</summary><pre></pre><button class="btn btn-ghost btn-sm" type="button">Copy</button></details>`;
  const call = plainCall(e);
  el.querySelector('details code').textContent = `${call.method} ${call.url}`;
  const texts = [x402Snippet(e), buyCommand(e, { atomsPerCredit: apc })];
  el.querySelectorAll('details').forEach((box, i) => {
    box.querySelector('pre').textContent = texts[i];
    const btn = box.querySelector('button');
    btn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(texts[i]); btn.textContent = 'Copied'; }
      catch { btn.textContent = 'Select to copy'; }
      setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
    });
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
  const category = $('cat-category').value;
  matches = search(catalog.entries, { q, maxPrice, category });
  shown = 0;
  $('cat-list').replaceChildren();
  $('cat-count').textContent = `${matches.length.toLocaleString()} of ${catalog.entries.length.toLocaleString()} endpoints`;
  const url = new URL(location.href);
  if (q) url.searchParams.set('q', q); else url.searchParams.delete('q');
  if (category) url.searchParams.set('category', category); else url.searchParams.delete('category');
  history.replaceState(null, '', url);
  more();
}

$('cat-setup').textContent = SETUP;
$('cat-mcp').textContent = mcpCommand();
const params = new URLSearchParams(location.search);
$('cat-q').value = params.get('q') ?? '';
for (const c of CATEGORIES) $('cat-category').append(new Option(c.title, c.slug));
try {
  const res = await fetch(CATALOG_PATH, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  catalog = await res.json();
  if (!Array.isArray(catalog.entries)) throw new Error('no entries');
  // One category per entry, worked out once; then the dropdown shows how many each has.
  const counts = {};
  for (const e of catalog.entries) { e.category = categorize(e); counts[e.category] = (counts[e.category] ?? 0) + 1; }
  for (const o of $('cat-category').options) if (o.value) o.textContent = `${categoryOf(o.value).title} (${(counts[o.value] ?? 0).toLocaleString()})`;
  $('cat-category').value = CATEGORIES.some(c => c.slug === params.get('category')) ? params.get('category') : '';
  $('cat-updated').textContent = catalog.updatedAt ? `Catalog refreshed ${new Date(catalog.updatedAt).toLocaleString()}.` : '';
  let timer;
  $('cat-q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 150); });
  $('cat-max').addEventListener('change', update);
  $('cat-category').addEventListener('change', update);
  $('cat-more').addEventListener('click', more);
  update();
} catch (err) {
  $('cat-count').textContent = `The catalog could not be loaded (${err.message}). It is served by the entry node at ${CATALOG_PATH}.`;
}
