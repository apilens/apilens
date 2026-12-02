---
name: apilens-brand
description: APILens brand kit v1.0 (October 2026) for AI reference: logo and eagle mark usage rules, Lens Indigo colour palette with hex/RGB/CMYK, Audiowide/Geist typography, and the ready-made assets (logos, app icons, favicons, fonts, letterhead, email signature). Use whenever work touches the APILens brand outside the product UI tokens.
when_to_use: User asks for a logo, icon, favicon, brand colour, wordmark, letterhead, email signature, deck/doc/marketing visual, social image, app-store listing art, README badge or any "make it look like APILens" request; or when adding brand files to apps/ui/public, apps/docs or deploy assets.
---

# APILens brand

Brand kit v1.0, October 2026. Everything binary lives in `assets/` next to this file;
read `references/assets.md` for the full inventory and `references/colours.md` for the
palette before picking a file or a colour.

## Identity in one line

A sketched eagle with soft 3D lighting and a glossy lens-and-heartbeat eye, next to the
"APILens" wordmark set in **Audiowide**. Primary colour **Lens Indigo `#5B4BFF`**.
Text is **Ink `#0D1117`** on light and **Snow `#F2F2F5`** on dark.

## Rules (non-negotiable)

1. **Clear space** around the logo equals the wordmark height on every side.
2. **Never recolour, invert, outline, skew or add effects to the eagle.** Pick the
   `-dark` or `-light` file for the background instead of changing the artwork.
3. **Below 48 px use the favicon / app icon, not the full sketch.** The sketch loses
   its lines at small sizes.
4. **Transparent files on coloured or photographic backgrounds**; the flat
   (non-transparent) files carry their own Paper or Night tile and are for plain
   documents.
5. **Audiowide is for the wordmark only.** Never set headings, buttons or body copy
   in it. Body and UI text is Geist; numbers, codes and addresses are Geist Mono.
6. **Lens Indigo is the only brand accent.** Use Indigo Ink for links on light, Indigo
   Light for accents on dark, Indigo Mist for tints. Do not introduce a second accent.
7. **Say "APILens"** with capital A, P, I and L. Never "ApiLens", "APILENS" or "Api Lens".

## Picking an asset

| Need | Take |
|---|---|
| Website / deck / doc header | `logo/apilens-logo-horizontal-<bg>-transparent.png` |
| Square or social placement | `logo/apilens-logo-stacked-<bg>-transparent.png` |
| Product sidebar or top bar | `logo/apilens-app-header-<bg>-transparent.png`, or the pre-sized `apps/ui/public/brand/*` set through `components/logo.tsx` |
| Icon-only, ≥ 48 px | `logo/apilens-eagle-<bg>-transparent.png` |
| Wordmark only | `logo/apilens-wordmark-<bg>.svg` (vector first) |
| App store / PWA / iOS | `app-icon/dark/…-1024.png`, `…-512-maskable.png`, 1024 square |
| Browser tab | `favicon/favicon.ico` + `favicon/apple-touch-icon-180.png` |
| Letter / PDF | `letterhead/apilens-letterhead-light.pdf`; edit the `.docx` for real letters |
| Email signature | `email-signature/apilens-email-signature.html`, host the two PNGs first |

`<bg>` is the background the file is drawn for: `dark` for dark surfaces, `light` for
light ones.

## Product UI (apps/ui)

The product never reads this kit directly. Colours come from
`apps/ui/design/tokens.json` (compiled to `src/styles/tokens.css`), which already
encodes the palette; the logo is served from pre-sized files in `apps/ui/public/brand/`
and rendered by `src/components/logo.tsx` (eagle, wordmark, or lockup; one file per
theme, CSS picks the visible one). To add a new size, export it from the full-size
artwork in `assets/logo/` and extend the width lists in `logo.tsx`; do not scale one
large PNG in the browser (that is what made edges look jagged before).

## Documents, decks and marketing

Use Geist for text, Geist Mono for figures, Audiowide nowhere except the supplied
wordmark files. Light pages: Paper background, Ink text, Slate secondary text, Mist Grey
hairlines, Lens Indigo for the single accent. Dark pages: Night background, Night
Surface panels, Snow text, Indigo Light accent. Keep print palettes to the CMYK values
in `references/colours.md` and ask for a proof.
