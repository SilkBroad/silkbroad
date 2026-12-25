// Daily visit totals for the site, counted inside nginx (njs, nginx.conf). Only totals are kept: no cookies, no IP
// addresses, no per-visitor records, nothing sent to a third party. They live in shared memory, so a restart starts
// again from zero.
//
// GET /visits.json answers the totals encrypted to PUBLIC_KEY, because how many visitors a site gets is its
// operator's business. Running your own copy of the site: put your own RSA key here (base64 SPKI), or remove it.
// njs runs this file, so keep to the JavaScript it knows (no destructuring, spread or optional chaining).
const PUBLIC_KEY = 'MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAyJyQPqEtHiuekkGvJcTaNYZgLJ7Wg/Z+ryezJr1PYAMs6XHyk+gZavB0I33RjPHuQhnYyjEWopyJvuOPx3oQ+615ghBfFh0kdm21u0lgaEBKOhPKzb9izlrBURQIEyt47v1Oa809d43cxWlFTBqtFWCStR1nrFNYXn5rUG7xqJ+mdeTJOmEJVoaYnK8NPZVIR6cGbVEKplIgQSMX4nulnBtUDrKyk1BalUPEOHvcF3zAP78jfVc9Iw2M/J/tBFHkhKGRoi/9mz7UQRf2Vv5xhht1xwD/3aFzAj0bajJkz3Jzo+AkS+zk9w7K5aidAcOV7/rekC2abSpGah75zYqgwsSX/gx96NYob4Pf1NkHwe2LGAtoPbfZiMP7f3JRIelYFh0Ud1D9LoYaQzu3TTlDtmN19F68m5LSjOcu9Sma1QhNAoGQ5tTiWVsZEIh6k/v05CvLfkSEZhnB+f0GS2xaaSLzD9hxq01bjYXngqj2mtOcjWZO/hWoI2YZor43VFKtAgMBAAE=';

const SEARCH_BOTS = /googlebot|google-inspectiontool|bingbot|yandex|baiduspider|duckduckbot|applebot|naver|yeti\/|seznambot/i;
const AI_BOTS = /gptbot|chatgpt|oai-searchbot|claude|anthropic|perplexity|ccbot|bytespider|google-extended|meta-external|amazonbot|mistral/i;
const SEARCH_HOSTS = /(^|\.)(google|bing|duckduckgo|yandex|yahoo|baidu|ecosia|kagi|naver|seznam|startpage)\.|^search\.brave\.com$/;
const AI_HOSTS = /(^|\.)(chatgpt\.com|openai\.com|claude\.ai|perplexity\.ai|gemini\.google\.com|copilot\.microsoft\.com)$/;

// What was asked for, or '' for things not worth counting (styles, scripts, health checks, probing for exploits).
function kind(uri) {
  const path = uri.replace(/^\/site(?=\/)/, '');
  if (path === '/' || path === '/index.html') return 'home';
  if (path === '/catalog.html') return 'catalog';
  if (path === '/buy-inference.html') return 'buy-inference';
  if (path === '/sell-inference.html') return 'sell-inference';
  if (path === '/market.html') return 'sellers';
  if (path === '/status.html') return 'status';
  if (path === '/silkbroad.mjs') return 'cli-download';
  if (path === '/llms.txt' || path === '/server.json') return 'agent-file';
  if (path === '/robots.txt' || path.startsWith('/sitemap')) return 'crawl-file';
  if (/^\/apis\/([a-z0-9-]+\.html)?$/.test(path)) return 'category';
  if (/^\/api\/[0-9a-f]{16}\.html$/.test(path)) return 'api-page';
  if (/^\/docs\/([a-z0-9-]+\.html)?$/i.test(path)) return 'docs';
  return '';
}

// Who asked. Many scrapers claim to be a browser; real ones also say they are opening a page (Sec-Fetch-Mode).
function who(agent, fetchMode) {
  if (/^silkbroad-/.test(agent)) return 'own-probe';
  if (SEARCH_BOTS.test(agent)) return 'search-bot';
  if (AI_BOTS.test(agent)) return 'ai-bot';
  if (/^mozilla\//i.test(agent) && fetchMode === 'navigate' && !/bot|crawl|spider|headless/i.test(agent)) return 'person';
  return 'tool';
}

// Where a person came from: 'site' is a click inside the site, everything else starts a visit.
function from(referer, host) {
  const match = /^https?:\/\/([^\/:?#]+)/i.exec(referer);
  if (!match) return 'direct';
  const source = match[1].toLowerCase();
  if (source === host.toLowerCase()) return 'site';
  if (AI_HOSTS.test(source)) return 'ai';
  if (SEARCH_HOSTS.test(source)) return 'search';
  return 'other-site';
}

// The totals one request adds to.
function counters(request) {
  const what = request.method === 'GET' && (request.status === 200 || request.status === 304) ? kind(request.uri) : '';
  if (!what) return [];
  const visitor = who(request.agent, request.fetchMode);
  const keys = [what + ' ' + visitor];
  if (visitor === 'person') {
    const source = from(request.referer, request.host);
    if (source !== 'site') keys.push('visit from-' + source);
  }
  return keys;
}

// Encrypts text for the holder of the private key: a one-time AES-256-GCM key, itself encrypted with RSA-OAEP.
// OAEP uses SHA-1, which is safe there: with SHA-256, njs 0.8 mixes in SHA-1 and nothing else can decrypt the result.
async function seal(text, publicKey) {
  const rsa = await crypto.subtle.importKey('spki', Buffer.from(publicKey, 'base64'), { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['encrypt']);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey('raw', secret, { name: 'AES-GCM' }, false, ['encrypt']);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, aes, Buffer.from(text));
  const key = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsa, secret);
  return { key: Buffer.from(key).toString('base64'), iv: Buffer.from(iv).toString('base64'), data: Buffer.from(data).toString('base64') };
}

// nginx evaluates this variable once per request, after the answer is sent (access_log in nginx.conf).
function count(r) {
  const now = new Date().toISOString();
  counters({ method: r.method, status: Number(r.variables.status), uri: r.variables.request_uri.split('?')[0],
    host: r.headersIn.Host || '', agent: r.headersIn['User-Agent'] || '', referer: r.headersIn.Referer || '',
    fetchMode: r.headersIn['Sec-Fetch-Mode'] || '' })
    .forEach(key => ngx.shared.visits.incr(now.slice(0, 10) + ' ' + key, 1, 0));
  return '';
}

async function report(r) {
  const totals = {};
  ngx.shared.visits.items().forEach(item => { totals[item[0]] = item[1]; });
  const sealed = await seal(JSON.stringify({ now: new Date().toISOString(), totals: totals }), PUBLIC_KEY);
  r.headersOut['Content-Type'] = 'application/json';
  r.headersOut['Cache-Control'] = 'no-store';
  r.return(200, JSON.stringify(sealed) + '\n');
}

export default { count, report, counters, seal };
