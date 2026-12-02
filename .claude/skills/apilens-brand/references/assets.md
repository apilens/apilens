# Asset inventory (`assets/`)

All raster files are PNG with transparency where the name says `-transparent`.
"dark" / "light" in a filename means **the background the file is drawn for**, not
the colour of the artwork.

## logo/
| File | What | Use |
|---|---|---|
| `apilens-eagle-{dark,light}[-transparent].png` | Eagle mark only, 1600×1600 | Icon-only contexts ≥ 48 px |
| `apilens-wordmark-{dark,light,indigo}.svg` | "APILens" in Audiowide, vector | Preferred wordmark source |
| `apilens-wordmark-{dark,light}-transparent.png` | Wordmark raster | When SVG is not accepted |
| `apilens-logo-horizontal-{dark,light}[-transparent].png` | Eagle + wordmark side by side, 2837×1109 | Website headers, decks, documents |
| `apilens-logo-stacked-{dark,light}[-transparent].png` | Eagle above wordmark | Square-ish placements, social |
| `apilens-app-header-{dark,light}[-transparent].png` | Compact lockup | Product sidebar / top bar |

## app-icon/{dark,indigo,light}/
`apilens-icon-<theme>-{1024,512,512-maskable,192,180}.png` and a `1024-rounded-preview`.
Store listing: `dark/…-1024.png`. Android / PWA manifest: `…-512-maskable.png`.
iOS: 1024 square (iOS rounds the corners itself).

## favicon/
`favicon.ico`, `favicon-{16,32,48}.png`, `apple-touch-icon-180.png`. Website root.

## fonts/
`Audiowide.ttf` (wordmark only), `Geist-Regular.ttf`, `Geist-SemiBold.ttf`, `GeistMono.ttf`.
All SIL Open Font License (fonts.google.com); `apps/ui` loads Geist through `next/font/google`.

## letterhead/
`apilens-letterhead-{light,dark}.{html,pdf}` (fonts embedded in the HTML), a
`-preview.png` of each, and `apilens-letterhead-editable.docx` for real letters.
Print the light PDF.

## email-signature/
`apilens-email-signature.html` (table-based, inline styles; placeholders in `[brackets]`,
two `src` URLs to replace after hosting `apilens-email-logo.png` and
`apilens-email-wordmark.png`), plus a `-preview.png`.
