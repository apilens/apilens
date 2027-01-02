# apiLens docs

The documentation site, built with [Fumadocs](https://fumadocs.dev) on Next.js and served at the
site root (`/getting-started/quickstart`, not `/docs/...`), so the old Mintlify URLs keep working.

```bash
pnpm --filter docs dev     # http://localhost:3300
pnpm --filter docs build
pnpm --filter docs typecheck
```

| Path | What |
| --- | --- |
| `content/(docs)/(start)/` | Get Started tab |
| `content/(docs)/(sdks)/` | SDKs tab: `(python)`, `(node)`, `(java)` framework guides, then the shared SDK feature pages |
| `content/(docs)/(product)/` | Product tab: what main-sandbox's app ships (Traffic, Explore, Traces, projects, account) |
| `content/(docs)/(guides)/`, `(api)/`, `(self-host)/` | Guides, API (ingest pages + generated endpoint pages) and Self-hosting tabs |
| `content/(blog)/` | Blog & Releases tab |
| `parked/` | Pages for modules not on main-sandbox yet; not built. See `parked/README.md` |
| `*/meta.json` | Tab title and sidebar order. A `(group)` folder adds no URL segment, so moving a page between tabs keeps its URL |
| `scripts/openapi.mjs` | Writes `openapi/ingest.json` (ingest paths of `api/openapi/apilens.v1.json`) before dev and build |
| `components/mdx.tsx` | MDX components, including the Mintlify ones the pages use |
| `next.config.mjs` | Redirects from old URLs, `.md` rewrites for "Copy Markdown" and `llms.txt` |
| `public/` | Screenshots, logos, favicons |
