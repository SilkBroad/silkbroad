// Bundles the SilkBroad CLI with its Base payment code (and viem) into one file, _site/silkbroad.mjs, so a buyer
// needs only Node 22: `curl -O https://silkbroad.com/silkbroad.mjs && node silkbroad.mjs help`. Needs `npm ci` in
// integration/testnet-payment first (the Dockerfile does it). The libp2p peer transport stays out of the bundle:
// its import fails with ERR_MODULE_NOT_FOUND and the CLI talks HTTP, as it does in a repo without that npm ci.
import { build } from 'esbuild';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const outfile = join(here, '_site', 'silkbroad.mjs');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

await build({
  entryPoints: [join(root, 'src', 'cli.mjs')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  legalComments: 'none',
  external: ['../integration/peer-transport/*', '../integration/mcp-sdk/*'],
  banner: { js: `// SilkBroad CLI ${version}, one-file build of https://github.com/SilkBroad/silkbroad (Apache-2.0).\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);` },
  logLevel: 'warning',
});
console.log(`Bundled the CLI into ${outfile} (${Math.round(statSync(outfile).size / 1024)} KB)`);
