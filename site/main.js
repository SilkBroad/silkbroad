// SilkBroad site: no dependencies.
document.documentElement.classList.remove('no-js');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* Reveal on scroll */
(() => {
  const els = document.querySelectorAll('.reveal');
  if (!('IntersectionObserver' in window) || reduced) { els.forEach(e => e.classList.add('in')); return; }
  const io = new IntersectionObserver(entries => {
    entries.forEach((e, i) => {
      if (e.isIntersecting) {
        setTimeout(() => e.target.classList.add('in'), (i % 6) * 70);
        io.unobserve(e.target);
      }
    });
  }, { rootMargin: '0px 0px -60px 0px' });
  els.forEach(e => io.observe(e));
})();

/* Card spotlight */
document.querySelectorAll('.card').forEach(card => {
  card.addEventListener('pointermove', ev => {
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${ev.clientX - r.left}px`);
    card.style.setProperty('--my', `${ev.clientY - r.top}px`);
  });
});

/* Code tabs and copy */
(() => {
  const box = document.querySelector('.code');
  if (!box) return;
  const tabs = box.querySelectorAll('[data-tab]');
  const panels = box.querySelectorAll('[data-panel]');
  tabs.forEach(t => t.addEventListener('click', () => {
    tabs.forEach(x => x.setAttribute('aria-selected', String(x === t)));
    panels.forEach(p => { p.hidden = p.dataset.panel !== t.dataset.tab; });
  }));
  const copy = box.querySelector('.copy');
  copy.addEventListener('click', async () => {
    const visible = [...panels].find(p => !p.hidden);
    const text = visible.innerText.split('\n').filter(l => !l.trim().startsWith('#')).join('\n').trim();
    try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; }
    catch { copy.textContent = 'Select to copy'; }
    setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
  });
})();

/* Terminal: replays the real output of `npm run demo` */
(() => {
  const el = document.getElementById('term-body');
  if (!el) return;
  const lines = [
    { cmd: 'npm run demo' },
    { out: '<span class="m">&gt; node scripts/demo.mjs</span>', d: 350 },
    { out: '<span class="k">Independent seller:</span> pFfr3g7OS556s3BUBQWC5Rbs9SqeVQXSf9-d4aP4fWM', d: 420 },
    { out: '<span class="k">Independent buyer: </span> BcwmLWZCIHcBvyN36XrppQ4tlBTcCgR3Pgnz-eCTIGQ', d: 260 },
    { out: 'Buyer found an offer for <span class="v">3 simulated credits</span> per job', d: 520 },
    { out: 'Seller found public, unfunded demand: <span class="v">A custom summarizer with JSON output</span>', d: 520 },
    { out: '<span class="ok">&#10003;</span> Verified streamed chunks: ["mock: He","llo Silk","Broad"]', d: 700 },
    { out: '<span class="ok">&#10003;</span> Verified local simulation receipt: 3 simulated credits; no funds moved', d: 520 },
  ];
  const prompt = '<span class="p">~/silkbroad</span> <span class="m">$</span> ';
  const html = lines.map(l => l.cmd ? prompt + l.cmd : l.out).join('\n');
  if (reduced) { el.innerHTML = html; return; }

  let buf = '';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const render = extra => { el.innerHTML = buf + (extra || '') + '<span class="caret"></span>'; };
  async function run() {
    for (;;) {
      buf = '';
      render();
      await sleep(700);
      for (const l of lines) {
        if (l.cmd) {
          let typed = '';
          for (const ch of l.cmd) { typed += ch; render(prompt + typed); await sleep(55 + Math.random() * 60); }
          buf += prompt + l.cmd + '\n';
          render();
        } else {
          await sleep(l.d);
          buf += l.out + '\n';
          render();
        }
      }
      buf += prompt;
      render();
      await sleep(6000);
    }
  }
  const io = new IntersectionObserver((e, o) => { if (e[0].isIntersecting) { o.disconnect(); run(); } });
  io.observe(el);
})();

/* Hero mesh: peers trading, with packets moving along links */
(() => {
  const c = document.getElementById('mesh');
  if (!c) return;
  const ctx = c.getContext('2d');
  let W = 0, H = 0, dpr = 1, nodes = [], packets = [], raf = 0;

  function size() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = c.clientWidth; H = c.clientHeight;
    c.width = W * dpr; c.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round(Math.min(70, Math.max(26, (W * H) / 22000)));
    nodes = Array.from({ length: n }, () => ({
      x: Math.random() * W, y: Math.random() * H,
      vx: (Math.random() - .5) * .22, vy: (Math.random() - .5) * .22,
      r: Math.random() * 1.6 + 1.2,
      seller: Math.random() < .45,
    }));
    packets = [];
  }

  const LINK = 170;
  function frame() {
    ctx.clearRect(0, 0, W, H);
    for (const p of nodes) {
      p.x += p.vx; p.y += p.vy;
      if (p.x < 0 || p.x > W) p.vx *= -1;
      if (p.y < 0 || p.y > H) p.vy *= -1;
    }
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const dx = a.x - b.x, dy = a.y - b.y, d = Math.hypot(dx, dy);
        if (d < LINK) {
          const alpha = (1 - d / LINK) * .28;
          ctx.strokeStyle = `rgba(96,165,250,${alpha})`;
          ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
          if (a.seller !== b.seller && Math.random() < .0016 && packets.length < 24) {
            packets.push({ a: a.seller ? b : a, b: a.seller ? a : b, t: 0, back: false });
          }
        }
      }
    }
    for (const p of nodes) {
      ctx.beginPath();
      ctx.fillStyle = p.seller ? 'rgba(147,197,253,.9)' : 'rgba(59,130,246,.95)';
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
    }
    // packets: job goes buyer -> seller (blue), output + payment come back (cyan)
    packets = packets.filter(k => {
      k.t += .012;
      if (k.t >= 1) { if (k.back) return false; k.back = true; k.t = 0; }
      const from = k.back ? k.b : k.a, to = k.back ? k.a : k.b;
      const x = from.x + (to.x - from.x) * k.t, y = from.y + (to.y - from.y) * k.t;
      const g = ctx.createRadialGradient(x, y, 0, x, y, 9);
      const col = k.back ? '103,232,249' : '96,165,250';
      g.addColorStop(0, `rgba(${col},1)`); g.addColorStop(1, `rgba(${col},0)`);
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.fill();
      return true;
    });
    raf = requestAnimationFrame(frame);
  }

  size();
  window.addEventListener('resize', () => { cancelAnimationFrame(raf); size(); reduced ? frame1() : frame(); });
  function frame1() { frame(); cancelAnimationFrame(raf); }
  if (reduced) frame1(); else frame();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelAnimationFrame(raf); else if (!reduced) { cancelAnimationFrame(raf); frame(); }
  });
})();

/* Live status teaser: the catalog count (remote MCP search) and the latest Base mainnet block */
(async () => {
  const count = document.getElementById('live-count');
  const block = document.getElementById('live-block');
  if (!count || !block) return;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }).then(r => r.json());
  post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_x402', arguments: { query: 'weather', limit: 1 } } })
    .then(j => { const n = j.result?.structuredContent?.count; if (n > 0) count.textContent = n.toLocaleString('en-US'); }).catch(() => {});
  const tick = () => post('https://mainnet.base.org', { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })
    .then(j => { if (/^0x[0-9a-f]+$/i.test(j.result)) block.textContent = '#' + parseInt(j.result, 16).toLocaleString('en-US'); }).catch(() => {});
  tick();
  setInterval(() => { if (!document.hidden) tick(); }, 4000);
})();
