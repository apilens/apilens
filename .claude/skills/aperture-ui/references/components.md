# Components

APILens UI is built on **Vibe** (monday.com's design system, `@vibe/core`).
Everything below is on `/design` in its states. If it isn't listed under
*Built*, it doesn't exist in this app yet: build it as its own step (Vibe
component first), add it to `/design` and here, then use it.

## Built

### Vibe exports (`@/vibe`, `@/vibe/icons`)

| Export | Notes |
|---|---|
| `Button`, `IconButton` | `kind` primary · secondary · tertiary; `color="negative"` for destructive; `loading`; IconButton needs `aria-label`, `hideTooltip` when the label is visible elsewhere |
| `TextField`, `Search`, `Checkbox`, `Toggle` | forms; `TextField title` is the label. A TextField without a visible title needs `inputAriaLabel` |
| `Dropdown` | popup or `boxMode`; `searchable`; grouped options `{ label, options: [{ value, label, startElement }] }`. Popup mode is Dialog-based (ClientOnly) |
| `Menu`, `MenuButton`, `MenuItem`, `MenuTitle`, `MenuDivider` | action menus and switchers; Dialog-based (ClientOnly); custom trigger via `triggerElement` |
| `Modal`, `ModalBasicLayout`, `ModalHeader`, `ModalContent` | mount only when open |
| `TabsContext`, `TabList`, `Tab`, `TabPanels`, `TabPanel` | touch `document` during render: ClientOnly (fallback at TabList's exact geometry: 40px row, 2px underline) |
| `Table`, `TableHeader`, `TableHeaderCell`, `TableBody`, `TableRow`, `TableCell` | tabular data; sticky header is z-index 2, so menus opening over a table need a higher `zIndex` |
| `ButtonGroup` | segmented choices; use our `PressedButtonGroup` (Vibe doesn't expose the selected option to assistive tech) |
| `Steps`, `Icon` | onboarding progress; `Icon` renders a Vibe icon by reference |
| `Heading`, `Text`, `Label`, `Link` | Mona Sans for both (titles `weight="medium"`, which renders 600). `Heading element="h1"` gives h1 semantics at another size. `Text` truncates to one line by default: pass `ellipsis={false}` (and `element="p"`) for paragraphs |
| `Avatar`, `Counter`, `Chips` | Avatar with `withoutTooltip` renders on the server |
| `AttentionBox`, `EmptyState`, `Skeleton`, `Loader`, `Divider` | notices and non-populated states (`EmptyState` is on `/design`; the others are exported for pages) |
| `Flex`, `Box`, `Tooltip`, `ThemeProvider` | exported; Tooltip is Dialog-based (ClientOnly) |
| icons (`@/vibe/icons`) | curated re-exports of `@vibe/icons` (see `src/vibe/icons.ts`); add more there. When a local variable holds an icon, don't name it `Icon` (it collides with Vibe's `Icon` component in the restyle lint) |

### Infrastructure (`src/vibe/`)

| Piece | Rule |
|---|---|
| `init.ts` | loaded first by the barrel; enables Vibe's server-side CSS collection |
| `style-registry.tsx` | `VibeStyleRegistry` in the root layout streams that CSS into the HTML (first paint styled, verified with JS off) |
| `client-only.tsx` | `<ClientOnly fallback>` for Dialog/Layer components and Tabs; give the fallback the real size |
| `theme.tsx` | `AppThemeProvider` (next-themes → `light-app-theme` / `dark-app-theme` / `black-app-theme` on `<html>`, default light), `useAppTheme()` |
| `scripts/build-theme.mjs` | generates the override block at the bottom of `src/styles/tokens.css`: Vibe's tinted neutrals become cool neutrals (clarity ink, crisp borders), a darker app frame than the page in dark and black, a richer selection and the brand wash. Change colors in the script and run `pnpm theme:build`; never edit the block by hand (`pnpm check` fails if it's stale) |

### Patterns (`src/components/patterns/`)

| Pattern | Rules |
|---|---|
| `AppShell` (client) | takes `scope` (project or org). Vibe surface (`bg-sidebar`) as the app frame; the page is one canvas (`bg-background`, 8px radius, layout border) inset 8px; only `<main>` scrolls. Desktop: the sidebar collapses to a 64px rail with its button or `[`, remembered in the `ap_sidebar` cookie (`SIDEBAR_COOKIE` in nav-config, read by the scope layouts so first paint is right). Below `md`: a top bar (menu button + scope) opens the sidebar in a native modal `<dialog>` drawer; Vibe popovers render inside it via `LayerProvider`; any route change closes it |
| `Sidebar` (client) | 256px (64px rail), top to bottom: `ScopeSwitcher`, `CommandPalette`, `SidebarNav`, `UsageMeter` (hidden in the rail), then `UserMenu` + collapse `IconButton` behind a hairline. No dropdowns, no section headings |
| `SidebarNav` (client) | flat: two groups (the work, then setup) separated by 16px, no headings or collapsible sections. Real `<Link>` rows (Vibe's ListItem can't navigate): 32px, 18px Vibe icon in `text-faint-foreground`, 14px Mona Sans label in `text-foreground`; hover `bg-sidebar-hover`; active `bg-sidebar-accent` (Vibe selected) + medium + `aria-current`; counts are Vibe `Counter` (`color="negative"`). Rail: 40px icon links, each named by a Vibe `Tooltip` (ClientOnly), a count becomes a danger dot |
| `nav-config.ts` | `Scope` (`{ kind: "project" \| "org", slug }`), `PROJECT_NAV` and `ORG_NAV` as groups of `{ segment, label, icon }`, `basePath`, `navFor`, `SIDEBAR_COOKIE`; drives the nav, the palette and both `[section]` routes (unknown segments 404) |
| `ScopeSwitcher` (client) | organization + project switcher (Vercel, Linear). Trigger: tenant mark, scope name, "{org} · {role}" or "{plan} plan · {role}", up/down `Sort` icon. Panel: Vibe `Dialog` (controlled, `showTrigger`/`hideTrigger` empty) + `DialogContentContainer`; Vibe `Search` (`debounceRate={0}`, refocused on every open); organizations left (hover/focus previews), projects right with your role; typing searches all organizations; picking a project keeps the section; footer links to the org's settings and New project. ↑↓ ←→ ↵ Esc. 320px stacked below `sm` |
| `UsageMeter` | the org's plan and requests this month: Vibe `ProgressBar`, `primary` until 90%, then `warning` plus "n% used"; links to the org's billing |
| `UserMenu` (client) | account row (avatar, name, email) as a Vibe `MenuButton` `triggerElement`: email title, Theme submenu (Light, Dark, Black), Log out |
| `CommandPalette` (client) | ⌘K or the search-shaped trigger (an icon in the rail) opens a Vibe `Modal` ("Jump to") with a `Dropdown` in `boxMode`: the scope's pages, projects grouped by organization, organizations |
| `ThemeSwitch` (client) | Vibe `IconButton` cycling light → dark → black; only on `/design` now (the app's theme lives in `UserMenu`) |
| `Placeholder` | every project and org page in the boilerplate: `PageHeader` + one line |
| `MenuLabelButton` (`vibe-a11y`) | text trigger for a Vibe Menu with a correct accessible name (Vibe's MenuButton with `text` renders `aria-label="false"`); menu `zIndex` 12 so it opens above sticky table headers |
| `PressedButtonGroup` (`vibe-a11y`) | Vibe ButtonGroup, left-aligned, selected option mirrored to `aria-pressed` |
| `PageHeader` | page title only: the noun the page is about, h1 semantics at Vibe h2 size (used by the section placeholder) |
| `AuthShell`, `Wordmark`, `EmailAuthFlow`, brand marks | monday-style auth: form left, a real product preview on `bg-brand-wash` right (drops below `lg`); email sign-in/up |
| `OnboardingFlow`, `WorkspacePreview` | five steps, one question each. The question sits at a fixed height (no jumping); "Step n of 5" over a segmented progress bar; Back (secondary) and Continue (primary) are box-aligned to the fields; Enter continues. The preview mirrors the real app on `bg-brand-wash` |
| `OptionCard`, `ChoiceRow` (`onboarding-choices`) | onboarding answers as taps: `OptionCard` multi-select (`aria-pressed`, icon well, title, one line, check); `ChoiceRow` single-select of equal-width cells (`radiogroup`, ←→). Selected = 2px primary edge (border + ring) on the brand wash, plus a check or checked state |
| `TenantAvatar`, `UserAvatar` | Vibe `Avatar`: tenant = square, color from the slug (FNV-1a) among royal · teal · grass_green · dark-red · navy · sofia_pink, all 4.5:1+ with white initials (no greys, no purples); person = round american_gray; both `withoutTooltip`, `aria-hidden` |

## Vibe 4.5.38 gotchas (worked around in `vibe-a11y.tsx` and the tests)

- `MenuButton` with `text` sets `aria-label="false"`: use a `triggerElement` (`MenuLabelButton`, `UserMenu`).
- `Search` debounces `onChange` by 400ms and only autofocuses on first mount: pass `debounceRate={0}` for in-memory filtering and focus it yourself when a reused panel reopens.
- `Search size="small"` has a 14px line box, which clips Mona Sans descenders: use `medium`.
- A native modal `<dialog>` makes Vibe's body-portaled popovers inert: wrap its content in `LayerProvider` (as `AppShell`'s drawer does).
- A server layout importing a constant from a `"use client"` module gets a client reference, not the value (why `SIDEBAR_COOKIE` lives in nav-config).
- `ButtonGroup` doesn't expose the selected option: use `PressedButtonGroup`.
- `MenuItem` acts on click only after its own hover state commits: real users are fine, but tests must hover first (`pick()` helper in `tests/visual.spec.ts`).
- Menu dialogs are portaled without a z-index: pass `zIndex` ≥ 12 when a menu can open over a sticky Table header.
- Tailwind utilities are layered and Vibe's CSS isn't, so a utility can't override a property Vibe sets (e.g. `justify-end` on `TableHeaderCell`); use a property Vibe doesn't set (`flex-row-reverse`).
- Dropdown in `boxMode` + `searchable` needs ↓ before Enter. `Combobox` is deprecated.

## Old concept → Vibe

| Earlier (Aperture) | Now |
|---|---|
| `Button` variants primary / secondary / ghost / destructive | `Button kind` primary / secondary / tertiary, `color="negative"` |
| `Input` + `Field` | `TextField` (title, validation) |
| `DropdownMenu*` | `MenuButton` + `Menu` + `MenuItem` |
| `Dialog*` | `Modal` + `ModalBasicLayout` + `ModalHeader` + `ModalContent` |
| `Tabs*`, `Segmented` | `TabsContext`/`TabList`/`Tab`, `ButtonGroup` |
| `Table*` | Vibe `Table` family |
| `Badge`, `StatusDot` | `Chips` (readOnly), `Label` |
| `Panel` | a bordered `bg-background` region or Vibe `Box`; no nested cards |
| `EmptyState`, `ErrorState`, `TableSkeleton` | Vibe `EmptyState`, `AttentionBox type="danger"`, `Skeleton` |
| `Banner` | Vibe `AlertBanner` |
| Phosphor icons | `@vibe/icons` via `@/vibe/icons` |

## Composition recipes

**Page:** `Heading type="h2"` (the noun) + `Text color="secondary"` description, actions on the right (filters → time range → one primary `Button`), then content regions stacked 16px apart (`gap-4`).

**Settings form:** `TextField`s with `title`, one primary `Button` per form, destructive actions last with `Button color="negative"` behind a `Modal` confirm that names the outcome.

**Table row actions:** last column, a tertiary `MenuButton` with `aria-label="<Row> actions"`; always visible or on hover and keyboard focus, never hover-only.
