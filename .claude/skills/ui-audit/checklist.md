# Aperture review checklist

Yes = pass. Items marked (auto) are already covered by ui-guard or ESLint;
confirm they ran rather than re-checking by eye.

Work one section at a time across everything in scope (by domain, not by
page). A "No" needs evidence: a `file:line` or a screenshot plus a measured
value. All "Yes" in a section is a valid outcome; report it as "No findings".

## A. Does it read as designed?

1. With the logo covered, does the page still look like a serious API observability product, not a template?
2. Is the title the noun the page is about (no greeting, no centered hero)?
3. Is there at most one primary (inverted) button in the view?
4. Is hierarchy carried by size and ink (three inks), not by color or heavy weight, with emphasis as a weight step and no italics? (italics auto)
5. Is brand teal limited to focus, selection, links and live state (≤ ~5% of pixels)?
6. Is every container a `Panel` (no nested panels, no row of identical icon+heading+text cards)?
7. Do group sizes follow the data, with no tile, panel or bullet invented to make a row of three?
8. Is the layout left-anchored, with centering only for empty and error blocks inside their panel?
9. Is each icon chosen for what it names (no rockets, sparkles, bolts or shields as shorthand), and left out where the label already says it?
10. Are there no gradients, glows, blur, emoji, ALL-CAPS eyebrows, side-stripe borders, or decorative badges? (auto)
11. Does it match `/design` for spacing rhythm, control heights and radius nesting, with nested radii concentric (inner = outer − gap)?
12. Do all shadows fall from one light source (above), and do all surfaces stay in one cool temperature?

## B. Data

13. Are numbers right-aligned with tabular figures in tables, and identifiers in mono?
14. Is every value formatted via `lib/format`, with units, no-break spaces, ≤2 decimals and a true minus? (partly auto)
15. Do missing values render as `<Empty/>`, and is zero visually distinct from no data?
16. Does every KPI tile have a delta against a named period and real history?
17. Do charts follow the form-first rule, fixed series order, one y-axis, legend for ≥2 series, and units, range and timezone shown?
18. Do threshold breaches use cell `tone`, keeping the number as the information?
19. Does demo data look measured (uneven values, real skew, natural timestamps), with no round placeholder numbers and no invented proof (uptime, customer counts, badges)?

## C. States and copy

20. Are all four states present: populated, empty (first use and no results), loading (skeleton shaped like the content), error?
21. Does the error state say what failed, what to do, and show a request id, without pretending to be empty?
22. Is everything in sentence case, with buttons as verb + object?
23. Do links and buttons name their destination or outcome, with no "Learn more", "Read more", "Get started" or "Submit"? (auto)
24. Is there no "Oops", "Something went wrong", "Welcome back", buzzwords or hype verbs, exclamation marks or placeholder data? (partly auto)
25. Are sentences free of em dashes and stacked triads ("fast, reliable and secure")? (em dash auto)
26. Do validation errors sit under their field and say how to fix them?
27. Is feedback inline next to the change, with toasts only for off-screen, non-critical results?

## D. Tenancy and permissions

28. Is the active project visible (switcher/avatar) and the environment labeled?
29. Is every gated action read through `useCan` / `Gated` / `Field editableBy` with an action from `capabilities.ts` (no role-name checks)?
30. Is disable vs hide vs read-only chosen per the rule, with a reason for each disabled control?
31. Do destructive actions follow the ladder (undo, then specific confirm, then type-the-slug), with buttons naming the outcome?
32. Is scope (env, range, tz) in the URL, and does switching projects keep the section?
33. Is there one system banner at most, in priority order?

## E. Interaction and accessibility

34. Does every control show a visible focus ring, with a logical tab order and nothing hidden under sticky headers?
35. Are actions `<Button>`, navigation `<Link>`, with no clickable divs? (auto)
36. Do icon-only buttons have `aria-label` and a tooltip?
37. Is status never shown by color alone?
38. Is there one `h1`, with `h2` for panels and no skipped levels?
39. Are landmarks right: one banner, one `main` (owned by `AppShell`), labeled navs, any footer a sibling of `main`?
40. Are transitions 100–200ms ease-out on color, opacity and transform only, with no load choreography, hover lift or reveal-on-scroll? (auto)
41. Is reduced motion respected?
42. Does content that moves or updates on its own for more than 5 s (live polling, odometers) have a visible Pause that stops both motion and refresh (WCAG 2.2.2)?

## F. Layout robustness (visual)

43. At 1440: no awkward empty columns, nothing stretched edge to edge that shouldn't be?
44. At 390: no horizontal page scroll; tables scroll inside their panel; header actions wrap cleanly; full-height areas use `dvh`, not `vh`? (vh auto)
45. In a row of tiles or side-by-side panels, do labels, values, sparklines and headers line up across siblings?
46. Do headings wrap balanced, and do multi-line descriptions avoid a single word on the last line?
47. Are long values (paths, names) truncated with the full value available, never overflowing?
48. Dark and light: is every surface, border and text legible, with no element vanishing in one theme?
49. Do loading → populated transitions avoid layout shift?
50. Does nothing in feature code set its own z-index (only the `auto` / `z-40` / `z-50` ladder from the primitives and `AppShell`)?
