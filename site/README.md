# SilkBroad site

The landing page (`index.html`, `style.css`, `main.js`), the catalog page (`catalog.html` from `build.mjs`, `catalog.js`,
`catalog-core.js`: searches the entry node's live `/x402-resale/catalog.json` from the same origin) and the documentation, which `build.mjs` renders from the
repository's own Markdown (`README.md`, `docs/`, `ROADMAP.md`, and a few integration READMEs) so docs never fork.
The network status page (`status.html` from `build.mjs`, `status.js`, `status-core.js`) checks the network from the
visitor's browser every 15 s: the entry node's signed `/v1/listings` (the node sends `Access-Control-Allow-Origin: *`
on public GETs), the catalog through the remote MCP server's `search_x402` (live count and refresh time), the site's
`build.txt`, and Base mainnet over public JSON-RPC. Its market map and price bands come from `status-snapshot.json`,
which `build.mjs` writes from the same daily catalog snapshot as the `/apis/` pages.
`discovery.mjs` adds `robots.txt`, `sitemap.xml` and `llms.txt` so crawlers and agents find the catalog without JavaScript.
`visits.js` runs inside nginx and counts daily totals (page kind, kind of visitor, where people came from) with no
cookies, IP addresses or third party. `/visits.json` serves them encrypted to the site operator's key.

```sh
cd site
npm ci
npm run build      # writes _site/
npm run serve      # build, then serve on http://localhost:4173
```

To add a docs page, add it to `SECTIONS` in `build.mjs`. Links between Markdown files are rewritten to site pages;
links to files that are not pages go to GitHub.

The `site` workflow builds on every pull request and deploys `_site/` to GitHub Pages from `main` once the
repository is public. Pages must be set to "GitHub Actions" as its source in the repository settings.

Until then the site can run on any cluster: `site/Dockerfile` (nginx, port 8080, serves at `/` and `/site/`) is
published by the same workflow as `ghcr.io/silkbroad/silkbroad-site` on every push to `main`, and Flux rolls it out
behind a tunnel at a path such as https://node.example.com/site/.

`buy-inference.html` and `sell-inference.html` count the AI inference endpoints in the catalog snapshot at build time:
`inference-core.mjs` reads kind and model family from each listing, `inference-pages.mjs` renders, `inference.js` filters
the table and loads live offers of independent sellers.
