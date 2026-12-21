// Catalog page logic without the DOM, so `npm test` can check it (test/site-catalog.test.mjs).
// The catalog is the x402 resale connector's public /catalog.json: { count, updatedAt, atomsPerCredit, entries:
// [{ id, service, price, method, description, example? }] }, price in credits (1 credit = $0.001 USDC).

export const ENTRY = Object.freeze({
  id: '0GTR36M7UErkTwI6uVlFoHV1M6v8KfudwqKc23axdAU',
  origin: 'https://node.silkbroad.com',
});
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const CATALOG_PATH = '/x402-resale/catalog.json';

// Zero-install search: a read-only remote MCP server (streamable HTTP) with the search_x402 tool over this catalog.
// Served by the x402 resale connector; buying still needs the local CLI below (the buyer's keys never leave them).
export const REMOTE_MCP_URL = 'https://silkbroad.com/mcp';
export const REMOTE_MCP_ADD = `claude mcp add --transport http silkbroad-search ${REMOTE_MCP_URL}`;

// server.json for the official MCP Registry (registry.modelcontextprotocol.io); the repository root keeps a copy.
export function serverJson() {
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'com.silkbroad/x402-catalog',
    title: 'SilkBroad x402 catalog',
    description: 'Search ~60,000 pay-per-call x402 APIs (USDC on Base) resold on the SilkBroad network.',
    version: '1.0.0',
    websiteUrl: 'https://silkbroad.com/catalog.html',
    repository: { url: 'https://github.com/SilkBroad/connectors', source: 'github' },
    remotes: [{ type: 'streamable-http', url: REMOTE_MCP_URL }],
  };
}

export const usd = (credits, atomsPerCredit = 1000) => '$' + (credits * atomsPerCredit / 1e6).toFixed(3);

// Words in the query must all appear in the description, id, method or service (case-insensitive).
export function search(entries, { q = '', maxPrice = Infinity } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(e => {
    if (!(e.price <= maxPrice)) return false;
    if (!words.length) return true;
    const hay = `${e.description ?? ''} ${e.id} ${e.method ?? ''} ${e.service}`.toLowerCase();
    return words.every(w => hay.includes(w));
  });
}

const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The CLI takes peer origins as https://HOST:PORT (src/protocol.mjs peerOrigin).
export const withPort = origin => /^https:\/\/[^:/]+$/.test(origin) ? origin + ':443' : origin;

// One command that buys one call of the entry from the entry node, paid in Base mainnet USDC. No --node: the CLI
// reads the entry node's own signed listings, so the buyer runs no node.
export function buyCommand(entry, { atomsPerCredit = 1000, entryNode = ENTRY } = {}) {
  const input = { resource: entry.id, input: entry.example ?? {} };
  const origin = withPort(entryNode.origin);
  return [
    `node silkbroad.mjs buy --key buyer.key \\`,
    `  --peer ${entryNode.id}@${origin} --peer-cert ${entryNode.id}=public \\`,
    `  --service ${entry.service} --cap ${entry.price} \\`,
    `  --input ${shellQuote(JSON.stringify(input))} \\`,
    `  --pay base --pay-mainnet --pay-token ${BASE_USDC} \\`,
    `  --pay-wallet buyer.evmkey --pay-max ${entry.price * atomsPerCredit}`,
  ].join('\n');
}

export const CLI_PATH = '/silkbroad.mjs';
export const SETUP = [
  'curl -fsSLO https://silkbroad.com/silkbroad.mjs     # the whole CLI in one file; needs only Node 22.13+',
  'node silkbroad.mjs keygen --out buyer.key           # your SilkBroad identity',
  'node silkbroad.mjs wallet --out buyer.evmkey        # new Base wallet: prints its address',
  '# send a little USDC on Base to that address, then copy a buy command below',
].join('\n');

// For agents: the same CLI as an MCP server (stdio). Tools: search_x402 (this catalog), list_offers, buy_service
// (input = an entry's buy_service_input), get_budget, get_receipt. --cap caps credits per call; --pay-max the atoms.
export function mcpCommand({ cap = 50, atomsPerCredit = 1000, entryNode = ENTRY } = {}) {
  const origin = withPort(entryNode.origin);
  return [
    `claude mcp add silkbroad -- node "$PWD/silkbroad.mjs" mcp --key "$PWD/buyer.key" \\`,
    `  --peer ${entryNode.id}@${origin} --peer-cert ${entryNode.id}=public --cap ${cap} \\`,
    `  --pay base --pay-mainnet --pay-token ${BASE_USDC} \\`,
    `  --pay-wallet "$PWD/buyer.evmkey" --pay-max ${cap * atomsPerCredit}`,
  ].join('\n');
}
