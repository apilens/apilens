<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Console (apps/ui)

- Styling is plain CSS beside each component (`src/components/**/*.css`, class prefixes such as `os-`, `al-`, `om-`, `ah-btn`) on the tokens in `design/tokens.json` (`pnpm --filter ui tokens` regenerates them). The Vibe guidance in `.claude/skills/aperture-ui` and `.claude/rules` targets `apps/console`, not this app.
- Check a change with `pnpm --filter ui typecheck` and the fake-backend specs for the area: `pnpm --filter ui test:e2e:fake e2e-fake/<area>.spec.ts` (it starts its own server on 3200, so stop any dev server there first).
- Look at every page you changed: the `design-reviewer` agent screenshots routes at desktop and mobile widths.
