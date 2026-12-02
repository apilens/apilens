# APILens brand colours

Machine-readable copies: `apilens-colours.css` (CSS custom properties) and
`apilens-colours.json` (name, hex, rgb, cmyk, use) in this folder.

| Name | Hex | RGB | CMYK | Use |
|---|---|---|---|---|
| Lens Indigo | `#5B4BFF` | 91, 75, 255 | 64, 71, 0, 0 | Primary brand colour: eagle eye, buttons, app icon background |
| Indigo Ink | `#4A3AE6` | 74, 58, 230 | 68, 75, 0, 10 | Links and accent text on light backgrounds |
| Indigo Light | `#8D82FF` | 141, 130, 255 | 45, 49, 0, 0 | Accent on dark backgrounds |
| Indigo Mist | `#C9C4FF` | 201, 196, 255 | 21, 23, 0, 0 | Soft tint, highlights |
| Ink | `#0D1117` | 13, 17, 23 | 43, 26, 0, 91 | Eagle lines, wordmark and text on light |
| Paper | `#FFFFFF` | 255, 255, 255 | 0, 0, 0, 0 | Light background, eagle head fill on dark |
| Snow | `#F2F2F5` | 242, 242, 245 | 1, 1, 0, 4 | Wordmark and text on dark |
| Night | `#0B0B0D` | 11, 11, 13 | 15, 15, 0, 95 | Dark background |
| Night Surface | `#131316` | 19, 19, 22 | 14, 14, 0, 91 | Dark panels and cards |
| Slate | `#556070` | 85, 96, 112 | 24, 14, 0, 56 | Secondary text on light |
| Mist Grey | `#DDE2E9` | 221, 226, 233 | 5, 3, 0, 9 | Hairlines and borders on light |

CMYK values are calculated conversions; ask the printer for a proof before a large run.

## Relationship to the product tokens

`apps/ui/design/tokens.json` is the source of truth for the product UI and already
carries these values (accent `#5b4bff` / `#4a3ae6`, backgrounds `#0b0b0d` / `#131316`,
ink `#0d1117`). Never hard-code a brand hex in `apps/ui`; use the generated
`src/styles/tokens.css` variables. This table is for everything *outside* the product:
marketing, documents, decks, email, print.
