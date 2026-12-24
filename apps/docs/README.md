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
| `content/(docs)/` | Documentation tab: guides, SDK reference, platform, self-hosting |
| `content/(blog)/` | Blog & Releases tab |
| `content/api-reference/` | API Reference tab intro; operations come from the OpenAPI spec |
| `*/meta.json` | Tab title and sidebar order |
| `scripts/openapi.mjs` | Writes `openapi/ingest.json` (ingest paths of `api/openapi/apilens.v1.json`) before dev and build |
| `components/mdx.tsx` | MDX components, including the Mintlify ones the pages use |
| `next.config.mjs` | Redirects from old URLs, `.md` rewrites for "Copy Markdown" and `llms.txt` |
| `public/` | Screenshots, logos, favicons |
