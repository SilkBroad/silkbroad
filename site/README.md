# SilkBroad site

The landing page (`index.html`, `style.css`, `main.js`), the catalog page (`catalog.html` from `build.mjs`, `catalog.js`,
`catalog-core.js`: searches the entry node's live `/x402-resale/catalog.json` from the same origin) and the documentation, which `build.mjs` renders from the
repository's own Markdown (`README.md`, `docs/`, `ROADMAP.md`, and a few integration READMEs) so docs never fork.
`discovery.mjs` adds `robots.txt`, `sitemap.xml` and `llms.txt` so crawlers and agents find the catalog without JavaScript.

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
