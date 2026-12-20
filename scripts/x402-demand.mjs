// Where do outside x402 buyers spend? (#280) Reads x402scan.com's public seller stats (public.sellers.bazaar.list:
// origins grouped from on-chain x402 payments) and prints the top origins by distinct paying wallets, so we list
// supply people already pay for. Usage: node scripts/x402-demand.mjs [--days 7] [--chain base] [--limit 40]
import { pathToFileURL } from 'node:url';
import { x402scan } from './x402scan-register.mjs';

const usd = amount => Number(amount) / 1e6; // x402scan stores USDC amounts in base units

export async function topDemand({ days = 7, chain = 'base', limit = 40, sortBy = 'unique_buyers', ...options } = {}) {
  const input = {
    pagination: { page: 0, page_size: limit },
    timeframe: days,
    ...(chain ? { chain } : {}),
    sorting: { id: sortBy, desc: true },
  };
  const data = await x402scan('list', input, { ...options, router: 'sellers.bazaar' });
  const items = Array.isArray(data) ? data : data?.items ?? [];
  return items.map(item => {
    const origin = item.origins?.[0] ?? {};
    return {
      origin: origin.origin ?? item.recipients?.[0] ?? '?',
      title: origin.title ?? origin.name ?? '',
      buyers: item.unique_buyers,
      txs: item.tx_count,
      usd: usd(item.total_amount),
      avgUsd: item.tx_count ? usd(item.total_amount) / item.tx_count : 0,
      facilitators: item.facilitators ?? [],
    };
  });
}

export function markdown(rows, { days }) {
  const lines = [`Top x402 origins by distinct paying wallets, last ${days} days (x402scan.com)`, '',
    '| # | Origin | Title | Buyers | Txs | Volume $ | Avg $/tx | Facilitators |', '|---|---|---|---|---|---|---|---|'];
  rows.forEach((r, i) => lines.push(`| ${i + 1} | ${r.origin} | ${String(r.title).replace(/\|/g, '/').slice(0, 60)} | ${r.buyers} | ${r.txs} | ${r.usd.toFixed(2)} | ${r.avgUsd.toFixed(4)} | ${r.facilitators.join(' ')} |`));
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
  const days = Number(opt('--days', 7));
  const rows = await topDemand({ days, chain: opt('--chain', 'base') || undefined, limit: Number(opt('--limit', 40)), sortBy: opt('--sort', 'unique_buyers') });
  console.log(markdown(rows, { days }));
}
