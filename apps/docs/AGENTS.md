<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Fumadocs

This site is built with [Fumadocs](https://fumadocs.dev) 17. Its APIs may also differ from your
training data; check its docs for the task at hand (https://fumadocs.dev/llms.txt lists every page).

- Pages live in `content/(docs)` (Documentation tab) and `content/(blog)` (Blog & Releases tab);
  the folder names in parentheses do not appear in URLs. The sidebar order is each tab's `meta.json`.
- The API Reference tab is generated from `api/openapi/apilens.v1.json` (ingest paths only) by
  `scripts/openapi.mjs`; `content/api-reference` holds only its intro page and tab settings.
- The pages still use Mintlify's MDX components (`<Note>`, `<Step title>`, `<Tab title>`, `<Frame>`,
  `<CardGroup>`, ...); `components/mdx.tsx` maps them onto Fumadocs. Use code-block meta
  `tab="..."` for code tabs and `title="..."` for a file name.
- SDK tests read some pages from disk (`packages/sdk-*/tests/*docs*`); keep their paths and the
  ```` ```log tab="Python" ```` fences they parse.

## Screenshots

Every screenshot has a light and a dark picture: `public/images/<name>.png` and
`public/images/<name>-dark.png`, same size, taken from the app in each theme (1440x900 at 2x for
full pages). Pages show them with `<ThemeImage src="/images/<name>.png" alt="…" />`, which shows
the one that matches the reader's theme. `pnpm check-images` (run before every build) fails on a
plain Markdown image from `/images/` or a missing `-dark.png`.

