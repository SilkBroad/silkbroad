// Network status page: live checks from the visitor's browser, a market map of the catalog, and Base blocks.
import { usd } from './catalog-core.js';
import {
  BASESCAN, BASE_RPCS, CATALOG_STALE_MS, MCP_URL, NODE_ORIGIN, PAYMENT_GAS, SPOTLIGHT_WORDS,
  ago, layoutClusters, overall, parseBlock, priceBands, rng, summarizeListings,
} from './status-core.js';

const $ = id => document.getElementById(id);
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const REFRESH = 15_000;
const fmt = n => Number(n).toLocaleString('en-US');

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else e.setAttribute(k, v);
  }
  e.append(...children);
  return e;
}

async function timed(fn, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  const t0 = performance.now();
  try { const value = await fn(ctl.signal); return { value, ms: performance.now() - t0 }; }
  finally { clearTimeout(timer); }
}

/* ---------- Base JSON-RPC ---------- */
let rpcIndex = 0;
async function rpc(method, params, signal) {
  for (let i = 0; i < BASE_RPCS.length; i++) {
    const url = BASE_RPCS[(rpcIndex + i) % BASE_RPCS.length];
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await res.json();
      if (j.result === undefined) throw new Error(j.error?.message ?? 'no result');
      rpcIndex = (rpcIndex + i) % BASE_RPCS.length;
      return j.result;
    } catch (e) { if (signal?.aborted) throw e; }
  }
  throw new Error('no Base RPC answered');
}

/* ---------- Checks ---------- */
const CHECKS = [
  { id: 'node', name: 'Entry node', what: 'Signed listings at node.silkbroad.com' },
  { id: 'catalog', name: 'x402 catalog', what: 'Resale catalog and its MCP search' },
  { id: 'base', name: 'Base mainnet', what: 'The chain every call settles on' },
  { id: 'site', name: 'Website', what: 'silkbroad.com itself' },
].map(c => ({ ...c, state: 'pending', samples: [], detail: '' }));
const byId = Object.fromEntries(CHECKS.map(c => [c.id, c]));

const RUN = {
  async node(signal) {
    try {
      const res = await fetch(NODE_ORIGIN + '/v1/listings', { signal, cache: 'no-store' });
      if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { http: true });
      const s = summarizeListings(await res.json());
      live.listings = s;
      if (!s.offers) return { state: 'degraded', detail: 'Reachable, but it lists no offers right now' };
      const fresh = s.expiresIn === null || s.expiresIn > 0;
      return { state: fresh ? 'up' : 'degraded',
        detail: `${fmt(s.offers)} signed offers · re-signed ${ago(s.signedAgo)}${s.routes.length ? ' · libp2p over WSS' : ''}` };
    } catch (e) {
      if (signal.aborted || e.http) throw e;
      // An older node release sends no CORS header: the page cannot read the listings, only see that it answers.
      await fetch(NODE_ORIGIN + '/v1/listings', { signal, mode: 'no-cors', cache: 'no-store' });
      return { state: 'up', detail: 'Answering (listing details load after the next node release)' };
    }
  },
  async catalog(signal) {
    const res = await fetch(MCP_URL, { method: 'POST', signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_x402', arguments: { query: spotlightWord(), limit: 4 } } }) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const r = (await res.json()).result?.structuredContent;
    if (!r || !Number.isFinite(r.count)) throw new Error('no catalog');
    live.count = r.count; live.catalogUpdated = r.updated_at; live.hits = r.hits ?? [];
    const age = r.updated_at ? Date.now() - Date.parse(r.updated_at) : Infinity;
    return { state: r.count > 0 && age < CATALOG_STALE_MS ? 'up' : 'degraded',
      detail: `${fmt(r.count)} APIs on sale · directories re-read ${ago(age / 1000)}` };
  },
  async base(signal) {
    const b = parseBlock(await rpc('eth_getBlockByNumber', ['latest', false], signal));
    if (!b) throw new Error('bad block');
    onBlock(b);
    const age = Date.now() / 1000 - b.timestamp;
    return { state: age < 60 ? 'up' : 'degraded', detail: `Block ${fmt(b.number)} · ${ago(age)}` };
  },
  async site(signal) {
    const res = await fetch('build.txt', { signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const sha = (await res.text()).trim();
    live.build = /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    return { state: 'up', detail: live.build ? `Serving build ${live.build.slice(0, 7)}` : 'Serving' };
  },
};

const live = { count: null, listings: null, hits: [], build: null, catalogUpdated: null };
let spotIndex = Math.floor(Math.random() * SPOTLIGHT_WORDS.length);
const spotlightWord = () => SPOTLIGHT_WORDS[spotIndex % SPOTLIGHT_WORDS.length];

function checkCard(c) {
  const card = el('article', { class: 'card st-check', 'data-state': c.state, id: 'check-' + c.id });
  card.append(
    el('div', { class: 'st-check-head' },
      el('span', { class: 'st-badge', 'aria-hidden': 'true' }),
      el('h3', { text: c.name }),
      el('span', { class: 'st-state' })),
    el('p', { class: 'st-what', text: c.what }),
    el('div', { class: 'st-latency' }, el('b'), el('span', { text: 'ms from you' })),
    spark(),
    el('p', { class: 'st-detail' }));
  return card;
}
function spark() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'st-spark'); svg.setAttribute('viewBox', '0 0 120 28'); svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const area = document.createElementNS(ns, 'path'); area.setAttribute('class', 'st-spark-area');
  const line = document.createElementNS(ns, 'polyline'); line.setAttribute('class', 'st-spark-line');
  svg.append(area, line);
  return svg;
}
const STATE_LABEL = { up: 'Operational', degraded: 'Degraded', down: 'Down', pending: 'Checking' };

function paintCheck(c) {
  const card = $('check-' + c.id);
  card.dataset.state = c.state;
  card.querySelector('.st-state').textContent = STATE_LABEL[c.state];
  card.querySelector('.st-detail').textContent = c.detail;
  const last = c.samples.at(-1);
  card.querySelector('.st-latency b').textContent = last === undefined ? '...' : Math.round(last);
  const pts = c.samples.slice(-24);
  if (pts.length) {
    const max = Math.max(...pts, 50);
    const xy = pts.map((v, i) => [pts.length === 1 ? 120 : (i / (pts.length - 1)) * 120, 26 - (v / max) * 22]);
    card.querySelector('.st-spark-line').setAttribute('points', xy.map(p => p.join(',')).join(' '));
    card.querySelector('.st-spark-area').setAttribute('d', `M${xy[0][0]},28 ` + xy.map(p => 'L' + p.join(',')).join(' ') + ` L${xy.at(-1)[0]},28 Z`);
  }
}

function paintOverall() {
  const o = overall(CHECKS);
  document.body.dataset.overall = o.state;
  $('st-title').textContent = o.title;
}

async function runChecks() {
  spotIndex++;
  await Promise.all(CHECKS.map(async c => {
    try {
      const { value, ms } = await timed(signal => RUN[c.id](signal));
      Object.assign(c, value);
      c.samples.push(ms);
    } catch (e) {
      c.state = 'down';
      c.detail = e.name === 'AbortError' ? 'No answer within 8 s' : 'Not reachable from your browser';
    }
    paintCheck(c);
    paintOverall();
  }));
  paintLive();
  $('st-checked').textContent = new Date().toLocaleTimeString();
}

/* ---------- Live numbers and spotlight ---------- */
function paintLive() {
  if (live.count !== null) countTo($('n-count'), live.count);
  if (live.listings?.resaleTiers) $('n-tiers').textContent = live.listings.resaleTiers;
  const list = $('st-spot');
  if (live.hits.length) {
    $('st-spot-word').textContent = spotlightWord();
    list.replaceChildren(...live.hits.slice(0, 4).map(h => el('li', {},
      el('a', { href: `api/${h.id}.html` }, el('b', { class: 'st-spot-price', text: '$' + Number(h.usd ?? h.price / 1000).toFixed(3) }),
        el('span', { text: String(h.description ?? h.id).slice(0, 140) })))));
  }
}
function countTo(node, target) {
  const from = Number(node.dataset.value || 0);
  node.dataset.value = target;
  if (reduced || from === target) { node.textContent = fmt(target); return; }
  const t0 = performance.now();
  const step = now => {
    const k = Math.min(1, (now - t0) / 1200);
    node.textContent = fmt(Math.round(from + (target - from) * (1 - (1 - k) ** 3)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------- Base blocks ---------- */
let lastBlock = null;
const blockTimes = [];
function onBlock(b) {
  if (lastBlock && b.number <= lastBlock.number) return;
  if (lastBlock) blockTimes.push((b.timestamp - lastBlock.timestamp) / Math.max(1, b.number - lastBlock.number));
  if (blockTimes.length > 20) blockTimes.shift();
  lastBlock = b;
  const n = $('b-number');
  n.textContent = fmt(b.number);
  n.href = `${BASESCAN}/block/${b.number}`;
  n.classList.remove('tick'); void n.offsetWidth; n.classList.add('tick');
  $('b-txs').textContent = fmt(b.txs);
  $('b-fee').textContent = b.baseFeeGwei < 0.01 ? b.baseFeeGwei.toFixed(4) : b.baseFeeGwei.toFixed(3);
  $('b-full').style.width = Math.round((b.fullness || 0) * 100) + '%';
  $('b-full-label').textContent = Math.round((b.fullness || 0) * 100) + '% full';
  const eth = (PAYMENT_GAS * b.baseFeeGwei) / 1e9;
  $('b-pay').textContent = eth.toFixed(9).replace(/0+$/, '') + ' ETH';
  if (blockTimes.length) $('b-time').textContent = (blockTimes.reduce((a, x) => a + x, 0) / blockTimes.length).toFixed(1) + ' s';
  map?.pulse();
}
setInterval(() => {
  if (lastBlock) $('b-age').textContent = ago(Date.now() / 1000 - lastBlock.timestamp);
}, 1000);
async function pollBlocks() {
  try { onBlock(parseBlock(await rpc('eth_getBlockByNumber', ['latest', false]))); } catch { /* the 15 s check reports it */ }
}

/* ---------- Market map ---------- */
let map = null;
function marketMap(canvas, tip, snapshot) {
  const clusters = layoutClusters(snapshot.categories);
  const total = snapshot.count;
  // Dots: each cluster's points scattered in its disc, sqrt-distributed so the centre is denser.
  for (const c of clusters) {
    const rand = rng([...c.slug].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619), 2166136261));
    c.pts = Array.from({ length: c.dots }, () => {
      const a = rand() * Math.PI * 2, d = Math.sqrt(rand());
      return { dx: Math.cos(a) * d, dy: Math.sin(a) * d, ph: rand() * Math.PI * 2, s: 0.6 + rand() * 0.9 };
    });
    c.flash = 0;
  }
  const pulses = [];
  let W = 0, H = 0, dpr = 1, hover = null, raf = 0;
  const ctx = canvas.getContext('2d');
  const pos = c => ({ x: c.x * W, y: c.y * H, r: c.r * Math.min(W, H * 1.25) });
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (reduced) draw(0);
  }
  function draw(t) {
    ctx.clearRect(0, 0, W, H);
    const hub = { x: W / 2, y: H / 2 };
    // Spokes.
    for (const c of clusters) {
      const p = pos(c);
      ctx.strokeStyle = c === hover ? 'rgba(147,197,253,.45)' : 'rgba(96,165,250,.10)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hub.x, hub.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    }
    // Pulses travelling out to a cluster.
    for (let i = pulses.length - 1; i >= 0; i--) {
      const q = pulses[i];
      const k = (t - q.t0) / 1400;
      if (k >= 1) { q.c.flash = 1; pulses.splice(i, 1); continue; }
      if (k < 0) continue;
      const p = pos(q.c), e = 1 - (1 - k) ** 2;
      const x = hub.x + (p.x - hub.x) * e, y = hub.y + (p.y - hub.y) * e;
      const g = ctx.createRadialGradient(x, y, 0, x, y, 10);
      g.addColorStop(0, 'rgba(103,232,249,.95)'); g.addColorStop(1, 'rgba(103,232,249,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 10, 0, Math.PI * 2); ctx.fill();
    }
    // Clusters.
    for (const c of clusters) {
      const p = pos(c);
      const glow = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 1.6);
      const a = 0.16 + c.flash * 0.35 + (c === hover ? 0.18 : 0);
      glow.addColorStop(0, `rgba(59,130,246,${a})`); glow.addColorStop(1, 'rgba(59,130,246,0)');
      ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 1.6, 0, Math.PI * 2); ctx.fill();
      for (const d of c.pts) {
        const tw = reduced ? 0.8 : 0.55 + 0.45 * Math.sin(t / 900 + d.ph);
        ctx.fillStyle = `rgba(${c === hover || c.flash > 0.3 ? '186,230,253' : '147,197,253'},${(0.35 + 0.6 * tw).toFixed(3)})`;
        const sz = 1.6 * d.s;
        ctx.fillRect(p.x + d.dx * p.r - sz / 2, p.y + d.dy * p.r - sz / 2, sz, sz);
      }
      c.flash *= 0.94;
    }
    // Direct labels for the biggest clusters (and the hovered one).
    ctx.font = '600 12px Inter, ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    const labelled = W > 900 ? 12 : W > 560 ? 8 : 4;
    clusters.forEach((c, i) => {
      if (i >= labelled && c !== hover) return;
      const p = pos(c);
      const name = c.title.split(/,| and /)[0];
      ctx.fillStyle = c === hover ? '#e6edff' : 'rgba(198,214,245,.8)';
      ctx.fillText(name, p.x, p.y + p.r + 16);
    });
    // Hub.
    const hr = Math.max(16, Math.min(W, H) * 0.045);
    const halo = ctx.createRadialGradient(hub.x, hub.y, 0, hub.x, hub.y, hr * 3.2);
    halo.addColorStop(0, 'rgba(103,232,249,.55)'); halo.addColorStop(1, 'rgba(103,232,249,0)');
    ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(hub.x, hub.y, hr * 3.2, 0, Math.PI * 2); ctx.fill();
    const ring = reduced ? 0 : (t / 2400) % 1;
    ctx.strokeStyle = `rgba(103,232,249,${0.5 * (1 - ring)})`; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(hub.x, hub.y, hr * (1 + ring * 1.8), 0, Math.PI * 2); ctx.stroke();
    const core = ctx.createLinearGradient(hub.x - hr, hub.y - hr, hub.x + hr, hub.y + hr);
    core.addColorStop(0, '#67e8f9'); core.addColorStop(1, '#2563eb');
    ctx.fillStyle = core; ctx.beginPath(); ctx.arc(hub.x, hub.y, hr, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#e6edff';
    ctx.fillText('Entry node', hub.x, hub.y + hr + 18);
  }
  function loop(t) { draw(t); raf = requestAnimationFrame(loop); }
  function pick(ev) {
    const r = canvas.getBoundingClientRect();
    const x = ev.clientX - r.left, y = ev.clientY - r.top;
    let best = null, bestD = Infinity;
    for (const c of clusters) {
      const p = pos(c), d = Math.hypot(p.x - x, p.y - y);
      if (d < p.r + 14 && d < bestD) { best = c; bestD = d; }
    }
    return { best, x, y };
  }
  canvas.addEventListener('pointermove', ev => {
    const { best, x, y } = pick(ev);
    hover = best;
    canvas.style.cursor = best ? 'pointer' : 'default';
    if (!best) { tip.hidden = true; if (reduced) draw(0); return; }
    tip.replaceChildren(el('b', { text: best.title }),
      el('span', { text: `${fmt(best.count)} APIs · ${(best.count / total * 100).toFixed(1)}% of the catalog` }),
      el('span', { text: `From ${usd(best.cheapest?.price ?? 2, snapshot.atomsPerCredit)} per call · click to browse` }));
    tip.hidden = false;
    tip.style.left = Math.min(x + 14, canvas.clientWidth - tip.offsetWidth - 4) + 'px';
    tip.style.top = (y + 14) + 'px';
    if (reduced) draw(0);
  });
  canvas.addEventListener('pointerleave', () => { hover = null; tip.hidden = true; if (reduced) draw(0); });
  canvas.addEventListener('click', ev => {
    const { best } = pick(ev);
    if (best) location.href = `catalog.html?category=${encodeURIComponent(best.slug)}`;
  });
  new ResizeObserver(resize).observe(canvas);
  resize();
  if (!reduced) raf = requestAnimationFrame(loop);
  return {
    // One pulse per new Base block, to a cluster picked in proportion to its size.
    pulse() {
      if (reduced || document.hidden) return;
      let k = Math.random() * total;
      const c = clusters.find(x => (k -= x.count) < 0) ?? clusters[0];
      pulses.push({ c, t0: performance.now() });
    },
    stop() { cancelAnimationFrame(raf); },
  };
}

/* ---------- Snapshot breakdowns ---------- */
function bars(list, rows, max) {
  list.replaceChildren(...rows.map(r => el('li', {},
    el(r.href ? 'a' : 'span', { class: 'st-bar-label', ...(r.href ? { href: r.href } : {}), text: r.label }),
    el('span', { class: 'st-bar-track', 'aria-hidden': 'true' }, el('span', { class: 'st-bar-fill', style: `width:${Math.max(1, r.value / max * 100).toFixed(1)}%` })),
    el('span', { class: 'st-bar-value', text: r.text }))));
}

async function loadSnapshot() {
  try {
    const res = await fetch('status-snapshot.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const s = await res.json();
    if (!s.categories?.length) throw new Error('empty');
    countTo($('n-count'), live.count ?? s.count);
    $('n-cats').textContent = s.categories.length;
    $('n-median').textContent = usd(s.price.median, s.atomsPerCredit);
    $('n-min').textContent = usd(s.price.min, s.atomsPerCredit);
    $('st-sources').textContent = s.sources.map(x => `${x.source} (${fmt(x.read)} listings read)`).join(' and ');
    $('st-snap-date').textContent = s.updatedAt ? new Date(s.updatedAt).toUTCString().replace(/:\d\d GMT/, ' UTC') : 'the last build';
    const top = s.categories[0].count;
    bars($('st-cats'), s.categories.map(c => ({ label: c.title, href: `catalog.html?category=${encodeURIComponent(c.slug)}`, value: c.count, text: fmt(c.count) })), top);
    const bands = priceBands(s.histogram);
    const bandMax = Math.max(...bands.map(b => b.count));
    bars($('st-prices'), bands.map(b => ({
      label: b.lo === b.hi ? usd(b.lo) : b.hi >= 1000 ? `${usd(b.lo)} and up` : `${usd(b.lo)} to ${usd(b.hi)}`,
      value: b.count, text: `${fmt(b.count)} · ${(b.count / s.count * 100).toFixed(0)}%`,
    })), bandMax);
    map = marketMap($('st-map'), $('st-tip'), s);
  } catch (e) {
    console.warn('status snapshot:', e.message);
    for (const id of ['st-map-card', 'st-breakdown']) $(id).hidden = true;
  }
}

/* ---------- Start ---------- */
$('st-checks').replaceChildren(...CHECKS.map(checkCard));
CHECKS.forEach(paintCheck);
paintOverall();
loadSnapshot();
runChecks();
pollBlocks();
let next = Date.now() + REFRESH;
setInterval(() => {
  const left = Math.max(0, Math.ceil((next - Date.now()) / 1000));
  $('st-next').textContent = left + ' s';
  if (left === 0 && !document.hidden) { next = Date.now() + REFRESH; runChecks(); }
}, 1000);
setInterval(() => { if (!document.hidden) pollBlocks(); }, 2500);
