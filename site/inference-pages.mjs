// /buy-inference.html, /sell-inference.html and the home page's inference section: what AI inference is on sale and in
// use today, counted at build time from the catalog snapshot (inference-core.mjs). Without a snapshot the pages keep
// their instructions and drop the numbers. test/site-inference.test.mjs checks them.
import { PLAIN_REFUND, REMOTE_MCP_ADD, itemName, itemPath, usd, x402Snippet } from './catalog-core.js';
import { headMeta } from './discovery.mjs';
import { KINDS } from './inference-core.mjs';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n = x => x == null ? '-' : x.toLocaleString('en-US');
const kindTitle = Object.fromEntries(KINDS.map(k => [k.slug, k.title]));

const ACTIVITY = 'Buyers and calls are payments to the original x402 endpoints in the last 30 days, as Coinbase\'s public x402 list reports them. They are not sales on SilkBroad. A wallet that paid two endpoints counts twice, and endpoints that list does not cover show no use.';

const shell = ({ title, description, path, body, chrome, script = '' }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
${headMeta({ title, description, path })}
  <meta name="theme-color" content="#050b1f">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <div class="bg-grid" aria-hidden="true"></div>
  <div class="bg-glow" aria-hidden="true"></div>
${chrome.header}
  <main class="inf">
${body}
  </main>
${chrome.footer}
  <script type="module" src="inference.js"></script>
</body>
</html>
`;

const stat = (value, label) => `<div class="stat"><b>${value}</b><span>${label}</span></div>`;
const strip = stats => `    <section class="strip"><div class="wrap strip-inner inf-strip">${stats.join('')}</div></section>`;
const table = (id, heads, rows) => `<div class="inf-scroll"><table class="inf-table${heads[0][0] === 'Endpoint' ? ' inf-long' : ''}"${id ? ` id="${id}"` : ''}>
          <thead><tr>${heads.map(([label, num]) => `<th scope="col"${num ? ' class="num"' : ''}>${label}</th>`).join('')}</tr></thead>
          <tbody>
${rows.join('\n')}
          </tbody>
        </table></div>`;
const num = v => `<td class="num">${v}</td>`;
const asOf = catalog => catalog?.updatedAt ? `Counted on ${esc(new Date(catalog.updatedAt).toISOString().slice(0, 10))}. ` : '';
const code = (id, text) => `<div class="inf-code"><button class="btn btn-ghost btn-sm" type="button" data-copy="${id}">Copy</button><pre id="${id}">${esc(text)}</pre></div>`;

// The endpoint the buyer page shows how to call: the most used one that pins a model and lists an example chat.
export const sampleOf = (market, only) => market?.entries.find(e => e.family && e.buyers > 0 && Array.isArray(e.example?.messages) && (!only || only.has(e.id)));

const directSellers = `    <section class="wrap st-section" id="direct">
      <p class="eyebrow">Direct from sellers</p>
      <h2>Models people sell themselves.</h2>
      <p class="sub" id="inf-direct" aria-live="polite">Checking who is online...</p>
      <div id="inf-direct-list" class="cat-list"></div>
    </section>`;

export function buyPage({ market, catalog, only, chrome }) {
  const apc = catalog?.atomsPerCredit ?? 1000, price = p => usd(p, apc);
  const link = e => !only || only.has(e.id) ? itemPath(e) : `catalog.html?q=${e.id}`;
  const sample = sampleOf(market, only);
  const t = market?.total;
  const body = `    <section class="wrap inf-hero">
      <p class="eyebrow">Buy inference</p>
      <h1>AI models, <span class="grad">paid per call.</span></h1>
      <p class="sub">Call chat, image, speech and embedding models with a Base wallet and a little USDC. No account, no API key, no subscription${t ? `, from ${price(t.from)} a call` : ''}.</p>
      <div class="cta inf-cta"><a class="btn btn-primary" href="${market ? '#models' : 'catalog.html'}">Find a model</a><a class="btn btn-ghost" href="#call">See the code</a><a class="btn btn-ghost" href="sell-inference.html">Sell inference instead</a></div>
    </section>
${market ? `${strip([stat(n(t.endpoints), 'inference endpoints'), ...(t.sellers ? [stat(n(t.sellers), 'original sellers')] : []), stat(price(t.median), 'median price of a call'), ...(t.calls ? [stat(n(t.calls), 'calls in 30 days*')] : [stat(n(t.used), 'used in 30 days*')])])}

    <section class="wrap st-section" id="models">
      <p class="eyebrow">Supply</p>
      <h2>Choose by model.</h2>
      <p class="sub">Chat endpoints by the model they serve. Pick a row to see them. Images, speech and embeddings are in the full list below.</p>
      <div class="card inf-card">
        ${table('', [['Model'], ['Endpoints', 1], ['Sellers', 1], ['Cheapest call', 1], ['Median call', 1], ['Buyers*', 1]], [
    ...market.families.map(f => `          <tr><td><a href="#endpoints" data-family="${f.slug}">${esc(f.title)}</a></td>${num(n(f.endpoints))}${num(n(f.sellers))}${num(price(f.from))}${num(price(f.median))}${num(n(f.buyers))}</tr>`),
    ...(market.gateways.endpoints ? [`          <tr><td><a href="#endpoints" data-family="other">Many models, or another one</a></td>${num(n(market.gateways.endpoints))}${num(n(market.gateways.sellers))}${num(price(market.gateways.from))}${num(price(market.gateways.median))}${num(n(market.gateways.buyers))}</tr>`] : [])])}
      </div>
    </section>

    <section class="wrap st-section" id="endpoints">
      <h2>Every inference endpoint, most used first.</h2>
      <div class="cat-bar inf-bar">
        <input id="inf-q" type="search" placeholder="Search: deepseek, whisper, flux, vision..." aria-label="Search the endpoints" autocomplete="off">
        <select id="inf-kind" aria-label="Kind"><option value="">All kinds</option>${market.kinds.map(k => `<option value="${k.slug}">${esc(k.title)} (${n(k.endpoints)})</option>`).join('')}</select>
        <select id="inf-family" aria-label="Model"><option value="">All models</option>${market.families.map(f => `<option value="${f.slug}">${esc(f.title)}</option>`).join('')}<option value="other">Many models, or another one</option></select>
      </div>
      <p class="fine" id="inf-count" aria-live="polite">${n(market.entries.length)} endpoints</p>
      <div class="card inf-card">
        ${table('inf-list', [['Endpoint'], ['Kind'], ['Price', 1], ['Buyers*', 1]], market.entries.map(e =>
    `          <tr data-kind="${e.kind}" data-family="${e.kind === 'chat' ? e.family || 'other' : ''}"><td><a href="${esc(link(e))}">${esc(itemName(e))}</a>${typeof e.example?.model === 'string' ? `<small>${esc(e.example.model.slice(0, 60))}</small>` : ''}</td><td>${esc(kindTitle[e.kind])}</td>${num(price(e.price))}${num(e.buyers ? n(e.buyers) : '-')}</tr>`))}
      </div>
      <p><button id="inf-more" class="btn btn-ghost" type="button" hidden>Show more</button></p>
      <p class="fine inf-note">* ${asOf(catalog)}${ACTIVITY}</p>
    </section>
` : `
    <section class="wrap st-section"><p class="sub">Every model on sale is in the <a href="catalog.html">catalog</a>.</p></section>
`}
${directSellers}

    <section class="wrap st-section" id="call">
      <p class="eyebrow">Call it</p>
      <h2>Your existing x402 client works.</h2>
      ${sample ? `<p class="sub">This calls <a href="${esc(link(sample))}">${esc(itemName(sample))}</a> for ${price(sample.price)}. Every endpoint page has the same snippet with its own address and input.</p>
      ${code('inf-snippet', x402Snippet(sample))}` : '<p class="sub">Every endpoint page has a ready snippet with its address and input.</p>'}
      <p class="sub">Let your agent look for models itself:</p>
      ${code('inf-mcp', REMOTE_MCP_ADD)}
      <ul class="checks">
        <li><b>You see the price before you pay.</b> The listed price covers a request about the size of the endpoint's example. For a longer one the original seller may ask more, and the payment request then names that price. The most a call can cost is $0.05.</li>
        <li><b>Failed calls.</b> ${esc(PLAIN_REFUND)}</li>
        <li><b>Streaming.</b> Send <code>"stream": true</code> to a chat endpoint to read the answer as server-sent events. It arrives piece by piece when the original endpoint streams, and in one piece when it does not.</li>
        <li><b>Your prompt is readable</b> by us and by the seller that answers. Send nothing secret.</li>
      </ul>
    </section>`;
  return shell({ chrome, body, path: 'buy-inference.html', title: 'Buy AI inference per call in USDC, no API key · SilkBroad',
    description: market ? `${n(t.endpoints)} pay-per-call AI endpoints: DeepSeek, Llama, Qwen, GPT, Claude, images, speech and embeddings, from ${price(t.from)} a call in USDC on Base. No account, no API key.`
      : 'Chat, image, speech and embedding models, paid per call in USDC on Base. No account, no API key.' });
}

// Sells a local Ollama model with the published CLI and HTTP connector (docs/SELL.md has every step explained).
export const SELL_CONFIG = JSON.stringify({ url: 'http://127.0.0.1:11434', service: 'inference/llama-chat-v1', methods: ['POST'],
  paths: ['/v1/chat/completions'], timeoutMs: 60000, maxResponseBytes: 16000 }, null, 2);
export const SELL_EXAMPLE = { method: 'POST', path: '/v1/chat/completions',
  body: JSON.stringify({ model: 'llama3.2', max_tokens: 200, messages: [{ role: 'user', content: 'Say hello' }] }) };
export const SELL_SETUP = [
  'curl -fsSLO https://silkbroad.com/silkbroad.mjs',
  'curl -fsSLO https://silkbroad.com/http-api.mjs',
  'node silkbroad.mjs keygen --out seller.key       # your seller identity',
  'node silkbroad.mjs wallet --out seller.evmkey    # the wallet that gets paid; send it about $1 of ETH on Base for gas',
  'cloudflared tunnel --url http://127.0.0.1:8401   # prints your public https address; leave it running',
].join('\n');
export const SELL_SERVE = [
  'node silkbroad.mjs serve --key seller.key --bind 127.0.0.1:8401 \\',
  '  --public-url https://SOMETHING.trycloudflare.com:443 \\',
  '  --connector ./http-api.mjs --connector-config model.json \\',
  '  --offer 2 --max-seconds 60 --open-admission \\',
  '  --description "Chat completions from Llama 3.2 on my own GPU" \\',
  `  --example '${JSON.stringify(SELL_EXAMPLE)}' \\`,
  '  --pay base --pay-mainnet --pay-token 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \\',
  '  --pay-wallet seller.evmkey --pay-journal sales.sqlite --pay-rpc https://mainnet.base.org \\',
  '  --announce entry',
].join('\n');

export function sellPage({ market, catalog, only, chrome }) {
  const apc = catalog?.atomsPerCredit ?? 1000, price = p => usd(p, apc);
  const link = e => !only || only.has(e.id) ? itemPath(e) : `catalog.html?q=${e.id}`;
  const t = market?.total, top = market?.busiest[0];
  const share = t?.calls && top?.calls ? Math.round(100 * top.calls / t.calls) : 0;
  const body = `    <section class="wrap inf-hero">
      <p class="eyebrow">Sell inference</p>
      <h1>Agents already pay <span class="grad">for models like yours.</span></h1>
      <p class="sub">Put your GPU, your fine-tune or your API on an open market. Buyers call you directly and pay you directly in USDC on Base. No account, no approval, no fee today.</p>
      <div class="cta inf-cta"><a class="btn btn-primary" href="#start">Start selling</a>${market ? '<a class="btn btn-ghost" href="#demand">See the demand</a>' : ''}<a class="btn btn-ghost" href="buy-inference.html">Buy inference instead</a></div>
    </section>
${market ? `${strip([stat(n(t.calls ?? t.buyers), t.calls ? 'paid calls in 30 days*' : 'buyers in 30 days*'), stat(n(t.used), 'endpoints with buyers*'), ...(t.sellers ? [stat(n(t.sellers), 'sellers to compete with')] : []), stat(price(t.median), 'median price of a call')])}

    <section class="wrap st-section" id="demand">
      <p class="eyebrow">Demand and supply</p>
      <h2>What gets paid for, model by model.</h2>
      <p class="sub">Chat endpoints by the model they serve, busiest first. Open weights means you can run it yourself. The last row is gateways, where the buyer names the model, so nobody outside sees which one. Many calls and few sellers is where there is room for you.</p>
      <div class="card inf-card">
        ${table('', [['Model'], ['Calls*', 1], ['Buyers*', 1], ['Sellers', 1], ['Cheapest call', 1], ['Median call', 1], ['Weights']], market.families.map(f =>
    `          <tr><td>${esc(f.title)}</td>${num(n(f.calls))}${num(n(f.buyers))}${num(n(f.sellers))}${num(price(f.from))}${num(price(f.median))}<td>${f.open ? 'Open' : 'Closed'}</td></tr>`).concat(market.gateways.endpoints ? [
    `          <tr><td>Many models, or another one</td>${num(n(market.gateways.calls))}${num(n(market.gateways.buyers))}${num(n(market.gateways.sellers))}${num(price(market.gateways.from))}${num(price(market.gateways.median))}<td>Mixed</td></tr>`] : []))}
      </div>
      <h3 class="inf-h3">By kind of inference</h3>
      <div class="card inf-card">
        ${table('', [['Kind'], ['Calls*', 1], ['Buyers*', 1], ['Sellers', 1], ['Cheapest call', 1], ['Median call', 1]], market.kinds.map(k =>
    `          <tr><td>${esc(k.title)}</td>${num(n(k.calls))}${num(n(k.buyers))}${num(n(k.sellers))}${num(price(k.from))}${num(price(k.median))}</tr>`))}
      </div>
    </section>
${market.busiest.length ? `
    <section class="wrap st-section" id="busiest">
      <h2>The busiest endpoints today.</h2>
      <p class="sub">${share >= 30 ? `Demand is concentrated: the first one takes ${share}% of all inference calls counted here. ` : ''}Read what they offer before you set your price.</p>
      <div class="card inf-card">
        ${table('', [['Endpoint'], ['Kind'], ['Calls*', 1], ['Buyers*', 1], ['Price here', 1]], market.busiest.map(e =>
    `          <tr><td><a href="${esc(link(e))}">${esc(itemName(e))}</a></td><td>${esc(kindTitle[e.kind])}</td>${num(n(e.calls))}${num(n(e.buyers))}${num(price(e.price))}</tr>`))}
      </div>
      <p class="fine inf-note">* ${asOf(catalog)}${ACTIVITY} Prices are what a call costs through SilkBroad, at least $0.001 above the original.</p>
    </section>
` : ''}` : ''}
    <section class="wrap st-section" id="start">
      <p class="eyebrow">Start selling</p>
      <h2>List a local model in three steps.</h2>
      <p class="sub">This sells a model that <a href="https://ollama.com" rel="noopener">Ollama</a> serves on your machine. You need Node.js 22.13+ and cloudflared. Any OpenAI-compatible server works: change the address.</p>
      <h3 class="inf-h3">1. Get the tool, a key and a public address</h3>
      ${code('inf-setup', SELL_SETUP)}
      <h3 class="inf-h3">2. Say what you sell, in <code>model.json</code></h3>
      ${code('inf-config', SELL_CONFIG)}
      <h3 class="inf-h3">3. Go live</h3>
      ${code('inf-serve', SELL_SERVE)}
      <ul class="checks">
        <li><b>Your price.</b> <code>--offer 2</code> is $0.002 a call. It goes straight to your wallet; you pay the gas, well under a cent.</li>
        <li><b>Getting paid.</b> The payment is signed with the request and you collect it after you answer. A failed call is not charged.</li>
        <li><b>Your limits.</b> The buyer's request reaches your model as is. This setup answers up to 16,000 bytes in 60 seconds; cap <code>max_tokens</code> in your server.</li>
        <li><b>Selling someone else's API?</b> Check that its terms allow it.</li>
      </ul>
      <p><a class="btn btn-ghost" href="docs/sell.html">Read the full selling guide</a></p>
    </section>

${directSellers}`;
  return shell({ chrome, body, path: 'sell-inference.html', title: 'Sell AI inference to agents, paid in USDC · SilkBroad',
    description: `Sell your GPU, model or API to AI agents per call in USDC on Base.${t?.calls ? ` Agents made ${n(t.calls)} paid inference calls over x402 in the last 30 days.` : ''} No account, no approval, no fee today.` });
}

// Home page: the two doors, with today's numbers.
export function landingInference({ market, catalog }) {
  const apc = catalog?.atomsPerCredit ?? 1000, t = market?.total;
  const door = (href, title, text, go) => `          <a class="card inf-door" href="${href}"><h3>${title}</h3><p>${text}</p><span class="st-teaser-go">${go} &rarr;</span></a>`;
  return `    <section id="inference" class="section">
      <div class="wrap">
        <p class="eyebrow">Inference market</p>
        <h2>${t?.calls ? `${n(t.calls)} paid AI calls in 30 days.` : 'Buy a call, or sell one.'}</h2>
        <p class="sub">${t?.calls ? 'That is what buyers paid for at public x402 inference endpoints. You can call each of those endpoints through SilkBroad.' : 'Agents pay for AI models per call, in USDC on Base.'}</p>
        <div class="inf-doors">
${door('buy-inference.html', 'Buy inference', t ? `${n(t.endpoints)} endpoints for chat, images, speech and embeddings, from ${usd(t.from, apc)} a call. No account, no API key.` : 'Chat, image, speech and embedding models. No account, no API key.', 'Find a model')}
${door('sell-inference.html', 'Sell inference', `See which models get paid for${t?.sellers ? `, and the ${n(t.sellers)} sellers behind them` : ''}. List yours in three steps, no fee today.`, 'See the demand')}
        </div>${t ? `
        <p class="fine inf-note">${asOf(catalog)}Calls are payments to the original endpoints, as Coinbase's x402 list reports them, not sales on SilkBroad.</p>` : ''}
      </div>
    </section>
`;
}
