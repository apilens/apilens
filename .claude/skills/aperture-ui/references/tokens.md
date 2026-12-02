# Tokens (on Vibe)

**Source of truth: Vibe's tokens** (`@vibe/core/tokens`, imported first in
`src/app/layout.tsx`). They switch with the theme class on `<html>`:
`light-app-theme` (default), `dark-app-theme`, `black-app-theme`.

`src/styles/tokens.css` has two parts:

1. A **bridge** (hand-written): maps the color names our Tailwind utilities use
   onto Vibe variables, so layout code and Vibe components can never disagree.
2. A **generated theme block** at the bottom (from `scripts/build-theme.mjs`):
   overrides ~40 of Vibe's own variables per theme. Vibe's tinted neutrals
   (lavender in light, navy in dark) become cool neutrals at the same
   lightness (hue 252–255, chroma .008 light / .012 dark; black stays pure);
   near-black and near-white ink; crisp borders; dark and black get an app
   frame darker than the page; a richer selection and a brand wash
   (`bg-brand-wash`, Vibe's highlight color) for showcase panels. Never edit the block by hand: change the
   script, run `pnpm theme:build` (`pnpm check` fails if the block is stale).
   The light selector is `:root:not(.dark-app-theme):not(.black-app-theme),
   .light-app-theme`, because a plain `:root` would override Vibe's dark values
   on `<html>`.

## Bridge

| Tailwind utility | `--ap-*` | Vibe variable | Light / dark / black (after the generated block) |
|---|---|---|---|
| `bg-sidebar` | sidebar | `--primary-surface-color` | #f1f2f5 / #131518 / #090909 (app frame) |
| `bg-sidebar-hover` | sidebar-hover | `--primary-background-hover-color` | translucent grey |
| `bg-sidebar-accent` | sidebar-active | `--primary-selected-color` | #dbedff / #1d3451 / #1a2f49 |
| `bg-background`, `bg-card`, `bg-popover`, `bg-field` | background… | `--primary-background-color` | #ffffff / #1b1d1f / #111111 |
| `bg-muted` | muted | `--allgrey-background-color` | #f6f7fa / #252729 / #1e1e1e |
| `bg-accent` | accent | `--primary-selected-color` | |
| `text-foreground` | foreground | `--primary-text-color` | #323335 / #dfe1e5 / #eeeeee |
| `text-muted-foreground`, `text-subtle-foreground` | muted/subtle | `--secondary-text-color` | #686a6c / #9c9ea2 / #aaaaaa |
| `text-faint-foreground` | faint | `--icon-color` | icons only |
| `border-border` | border | `--layout-border-color` | #dee0e2 / #343539 / #2e2e2e |
| `border-input` | input | `--ui-border-color` | #c5c7c9 / #616367 / #5d5d5d |
| `bg-primary`, `bg-brand`, `ring` | primary, brand | `--primary-color` | #0073ea (monday blue) |
| `text-brand-text` | brand-text | `--link-color` | |
| `text-success` / `warning` / `danger` | status | `--positive-color` / `--warning-color` / `--negative-color` | warning yellow is a fill, never text on white |
| `shadow-overlay` | shadow-overlay | `--box-shadow-medium` | |
| `bg-chart-1..8` | chart-* | raw (validated palette, per theme) | data viz only |

`pnpm ui:contrast` resolves every pair through Vibe plus the generated block, for all three themes.
`pnpm design:sync` writes the resolved light values into `DESIGN.md`.

## Type, radius, spacing

| | Values | Use |
|---|---|---|
| fonts | `font-sans` and `font-display` Mona Sans · `font-mono` IBM Plex Mono | Vibe `Text` / `Heading` read Mona Sans through Vibe's font variables; use the classes only in our own patterns |
| sizes | Tailwind `text-xs` 12 · `text-sm` 13 · `text-base` 14 · `text-lg` 16 · `text-xl` 20 | body is 14px (Vibe text2); nav labels `text-base` |
| radius | `rounded-sm` 4 (Vibe small) · `rounded-lg` 8 (Vibe medium) | controls 4, regions 8; Vibe components bring their own |
| spacing | 4px scale (`gap-1`…`gap-6`) | Vibe's `--space-*` match it |
| motion | 100–200ms `ease-out` | Vibe components animate themselves |

## Changing the brand or a color

Edit `scripts/build-theme.mjs` (it overrides Vibe's variables in CSS, which is
what Vibe's `ThemeProvider` `themeConfig` does, but it also gets the first
paint right with JavaScript off). Then `pnpm theme:build`, `pnpm ui:contrast`,
`pnpm design:sync`, and look at `/design` in light, dark and black. Never
hand-edit the generated block or override Vibe's component CSS.
