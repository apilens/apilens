---
name: aperture-ui
description: How to build and change APILens product UI on Vibe, monday.com's design system (@vibe/core), without it looking AI-generated. Use for ANY UI work in this project, even small tweaks. That means creating or editing a page, component, layout, form, table, chart, empty/loading/error state, style, color, icon, spacing, theme, copy or microcopy, and adding Vibe components.
when_to_use: User asks to build a screen, add a component, restyle something, fix layout, write UI copy, add a chart or KPI, change the theme, handle permissions in the UI, or make something "look better / less generic / more like monday".
---

# Building APILens UI on Vibe

The UI is `apps/console`: paths below are relative to it, and pnpm scripts run there (`pnpm --filter console <script>` from the repo root).

APILens is built on **Vibe** (`@vibe/core`, monday.com's open-source design
system). Vibe owns the look: color tokens, components,
light/dark/black themes. Our job is composing it precisely (structure, states,
copy, data) and never fighting it. Distinctiveness comes from the product
(API data shown well), not from restyling Vibe.

## The philosophy: clarity

A multi-tenant SaaS is a working tool, so every screen should read like a
well-set technical document: near-black ink (12:1) and real-grey secondary
text (6:1), cool neutral greys, solid 1px edges between solid surfaces, one
typeface (Mona Sans) and tenancy always visible at full strength. Color only
where it means something. Full text: `DESIGN.md`, "Philosophy: clarity".
Colors change only in `scripts/build-theme.mjs` (`pnpm theme:build`).

## The workflow (every UI task)

1. **Locate the reference.** Check *Built* in [references/components.md](references/components.md) and `/design`. Then find how monday.com solves the same screen and which Vibe components it uses (catalog: vibe.monday.com).
2. **Spec it in 5 lines:** the object the page is about · the ONE primary action · the data shown · the four states · who can do what.
3. **Compose** from `@/vibe` (components) and `@/vibe/icons`, plus our `components/patterns`. Need a Vibe component that isn't exported yet? Add the named export to `src/vibe/index.ts`, show it on `/design`, then use it.
4. **Fill the states** (populated, empty, loading, error) with real domain copy. Rules: [references/states-and-copy.md](references/states-and-copy.md).
5. **Check:** `pnpm check` (ui-guard, contrast in 3 themes, DESIGN.md sync, typecheck, ESLint).
6. **Look at it.** `pnpm dev` (3100), screenshots in light, dark and black at 1440×900 and 390×844, plus one load with JavaScript disabled (the first paint must already be styled). Read the browser console: no hydration errors.
7. **Report honestly:** what you verified visually, what passed checks, what you didn't verify.

## Which Vibe component?

| Need | Use |
|---|---|
| Any action | `Button` (`kind`: primary · secondary · tertiary; `color`: negative for destructive; `size`; `loading`; `leftIcon`) · icon-only: `IconButton` with `aria-label` |
| Text input / search field | `TextField` (with `title`, `validation`) · `Search` for live filtering |
| Pick one or many | `Dropdown` (popup, or `boxMode` inline; `searchable`, grouped `options`) · avoid `Combobox` (deprecated) |
| Action menu / switcher | `MenuButton` + `Menu` + `MenuItem` / `MenuTitle` / `MenuDivider`. Custom trigger: `triggerElement` (see `UserMenu`). The org + project switcher is `ScopeSwitcher` (Vibe `Dialog`), not a Menu |
| Dialog | `Modal` + `ModalBasicLayout` + `ModalHeader` (title, description) + `ModalContent` |
| Views of one object | `TabsContext` + `TabList` + `Tab` + `TabPanels` |
| Tabular data | `Table` family |
| Titles / text | `Heading` (Mona Sans; `type` h1–h3, `weight="medium"` for titles) · `Text` (Mona Sans; `type` text1–text3, `color`, `ellipsis`) |
| Status / attribute | `Chips` (readOnly, `color`) · counts: `Counter` |
| People / projects | `Avatar` via our `UserAvatar` / `TenantAvatar` |
| Notices | `AttentionBox` (inline) · `AlertBanner` (system) · `Toast` (off-screen results) |
| Non-populated states | `EmptyState` · `Skeleton` · `Loader` |
| Layout helpers | `Flex` / `Box` or Tailwind layout classes |

**Not in Vibe → our pattern on Vibe tokens.** Navigation links (Vibe's `ListItem` has no `href` and uses `role="option"`), the search-shaped ⌘K trigger, nav-section toggles. Style them only with our Tailwind names, which resolve to Vibe variables (`bg-sidebar`, `bg-sidebar-hover`, `bg-sidebar-accent`, `text-foreground`, `text-muted-foreground`, `text-faint-foreground`, `border-border`, `border-input`).

## Rules that keep it working

- **Imports:** only `@/vibe` and `@/vibe/icons`. ESLint and ui-guard (`vibe-import-path`) block direct `@vibe/*` imports, because `src/vibe/init.ts` must load before Vibe for server-side CSS.
- **Server rendering:** `@/vibe` is a client boundary, so server components can render Vibe components with serializable props (strings, numbers, elements; not functions). Dialog/Layer-based components (Tooltip, MenuButton, Modal, Dropdown popup, Tabs, and Avatar/IconButton *with* tooltips) go inside `<ClientOnly fallback={same-size placeholder}>` or mount only after interaction. Prefer `withoutTooltip` / `hideTooltip` when the label is already visible.
- **No restyling:** use Vibe props. Call sites add only layout/spacing classes. Never override Vibe's colors, radius or type with classes.
- **Theme:** `useAppTheme()` from `@/vibe/theme` (`light` default, `dark`, `black`). Brand changes go through Vibe's `ThemeProvider` `themeConfig`, never by editing component CSS.
- **Icons:** `@/vibe/icons` only (20px grid; nav uses 18, inline 16). Pick by meaning, never metaphor.
- **Fonts:** one typeface, wired once in `layout.tsx`: Mona Sans for text and titles, IBM Plex Mono for code. `font-sans` and `font-display` are both Mona Sans; `font-mono` is Plex Mono. No light display weights.
- **Formatting:** only via `@/lib/format`.
- **No AI tells:** no gradients, glows, emoji, hover-lift/scale, pulsing decoration, italics, ALL-CAPS labels, `h-screen`, em dashes in sentences, "Learn more"/"Submit" labels, hype verbs.
- **Suppression** needs a reason: `ui-guard-ignore <rule>: <why>` on the same or previous line.
- **Known noise:** Vibe 4.5 logs a React 19 dev-only warning ("Accessing element.ref was removed") in some compositions (seen on `/design`). It comes from inside Vibe and is harmless; don't chase it in our code.

## Defaults vs decisions (what scripts can't catch)

The tell is a choice nobody made. Check the judgment calls in
[references/anti-slop.md](references/anti-slop.md): counts follow the data,
layout is left-anchored, siblings align across a row, icons are chosen for
meaning, demo numbers look measured, and Vibe is used as designed rather than
re-skinned. A deliberate exception is fine when you can say why in one
sentence tied to the content.

## Tenancy and permissions (every tenant-scoped screen)

- Pages live under `src/app/projects/[slug]/`. Read permissions with `useCan(action)` / `<Gated>`; action names come from `src/lib/capabilities.ts` (shared with OPA). Never check role names in components.
- Disable plus a reason by default (Vibe `disabledReason` on IconButton, or a visible hint); hide only admin-only surfaces irrelevant to others; read-only for forms a viewer can see.
- Keep scope in the URL (`?env=&range=&tz=`). Label production. One system banner slot (Vibe `AlertBanner`).
- Full rules: [references/saas-patterns.md](references/saas-patterns.md).

## Reference files (read the one the task touches)

- [references/components.md](references/components.md): what's built (Vibe exports and our patterns), props, composition recipes
- [references/tokens.md](references/tokens.md): the Tailwind → Vibe token bridge, themes, type, radius, spacing, and how to change the brand safely
- [references/states-and-copy.md](references/states-and-copy.md): empty/loading/error rules, microcopy, error formula, numbers and time, demo data that looks measured
- [references/data-display.md](references/data-display.md): tables, KPIs, charts (validated palette, mark specs), timestamps
- [references/saas-patterns.md](references/saas-patterns.md): multi-tenant UX (switching, permissions, settings, API keys, banners, scope)
- [references/anti-slop.md](references/anti-slop.md): the tells of generated UI and what replaces each; entries about fonts, depth and our own palette predate Vibe and are superseded by Vibe's choices
- [references/motion-a11y.md](references/motion-a11y.md): motion, live-content pause, focus, keyboard, landmarks, hit targets, reduced motion
