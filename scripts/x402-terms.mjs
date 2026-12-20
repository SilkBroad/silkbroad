// Read an x402 upstream's own terms before reselling it (#280). For each host, fetches the home page and common
// terms paths and prints their text (HTML stripped), so the terms can be read from a CI log when the host is not
// reachable from where we work. An entry with a path (host/path or a full URL) fetches just that URL.
// Usage: node scripts/x402-terms.mjs HOST|URL [HOST|URL...]
import { pathToFileURL } from 'node:url';

export const TERMS_PATHS = ['/', '/terms', '/tos', '/terms-of-service', '/legal', '/llms.txt', '/.well-known/x402', '/openapi.json'];

// HTML -> plain text, whitespace collapsed; other bodies are only trimmed.
export function plainText(body, contentType = '') {
  let s = String(body);
  if (/html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(s)) {
    s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<a\s[^>]*href="([^"]*)"[^>]*>/gi, ' [$1] ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n');
  }
  return s.trim();
}

// One report section per path that answered 2xx; fetchFn is injectable for tests.
// readTerms('example.com/supported') reads only that path.
export async function readTerms(target, fetchFn = fetch, { max = 6000 } = {}) {
  const out = [];
  const [host, ...rest] = target.split('/');
  const paths = rest.length && rest.join('/') ? ['/' + rest.join('/')] : TERMS_PATHS;
  for (const path of paths) {
    const url = `https://${host}${path}`;
    try {
      const res = await fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
      if (!res.ok) { out.push(`## ${url} -> ${res.status}`); continue; }
      const text = plainText(await res.text(), res.headers.get('content-type') ?? '');
      out.push(`## ${url} -> ${res.status}\n${text.slice(0, max)}${text.length > max ? '\n[...cut]' : ''}`);
    } catch (err) {
      out.push(`## ${url} -> error ${err.message}`);
    }
  }
  return out.join('\n\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const hosts = process.argv.slice(2).flatMap(h => h.split(/[\s,]+/)).filter(Boolean)
    .map(h => h.replace(/^https?:\/\//, ''));
  if (hosts.length === 0) { console.error('usage: node scripts/x402-terms.mjs HOST [HOST...]'); process.exit(2); }
  for (const host of hosts) console.log(`# ${host}\n\n${await readTerms(host)}\n`);
}
