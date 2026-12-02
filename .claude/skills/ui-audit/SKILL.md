---
name: ui-audit
description: Read-only audit of APILens UI against the Aperture design system. Combines scripted checks (ui-guard, contrast, ESLint design rules) with a visual review by the design-reviewer subagent. Reviews by domain rather than page by page, requires evidence for every finding, groups findings by root cause, and returns them ranked with file:line, fixes and a fix order. Use when the user runs /ui-audit.
argument-hint: "[route like /projects/checkout-api, or a path under src/; default: changed files]"
disable-model-invocation: true
allowed-tools:
  - Read
  - Grep
  - Glob
  - Bash(pnpm --filter console ui:check *)
  - Bash(pnpm --filter console ui:check)
  - Bash(pnpm --filter console ui:contrast)
  - Bash(pnpm --filter console lint *)
  - Bash(pnpm --filter console lint)
  - Bash(pnpm --filter console exec eslint *)
  - Bash(git diff *)
  - Bash(git status *)
---

# /ui-audit

The UI is `apps/console`: paths are relative to it, and pnpm scripts run there (`pnpm --filter console <script>` from the repo root).

Target: **$ARGUMENTS** (if empty: files changed vs HEAD in `src/`, from `git diff --name-only HEAD -- src` plus untracked files, and the routes that render them).

**Do not edit files.** This produces findings; fixing is a separate step the user asks for.

Three rules apply to every pass:

- **Evidence or it isn't a finding.** Every finding has an exact location (`file:line`, or route + theme + width + screenshot path) and evidence (the offending code, or a measured value such as "row height 44px, expected 36px"). Drop anything you can't point at.
- **Review by domain, not by page.** Take one checklist section at a time across every file and route in scope. A domain pass catches the same mistake repeated on five screens; a page pass sees it five times and calls it local.
- **Zero findings is a valid result.** If a domain is clean, write "No findings" for it. Don't manufacture nits to look thorough.

## 1. Scripted pass

Run and collect:
- `pnpm ui:check <files>`: design-system and anti-slop rules
- `pnpm exec eslint <files>`: `@shadcn/lint` restyle, unknown-class and inline-style rules, plus React rules
- `pnpm ui:contrast`: only if `tokens.css` is in scope

## 2. Code pass, one domain at a time

Work through [checklist.md](checklist.md) section by section (A design · B data · C states and copy · D tenancy · E interaction and accessibility), each across all files in scope. Focus on what scripts can't decide: hierarchy, one primary action, counts that follow the data, alignment across siblings, icon choice, the four states, copy quality, demo data realism, permission gating, URL scope, semantics.

## 3. Visual pass

Delegate to the **design-reviewer** subagent with the routes in scope. Tell it the dev server is on http://localhost:3100 (start `pnpm dev` first if it isn't running), and to cover 1440×900 and 390×844 in dark and light. It returns screenshot paths and findings grouped by domain (checklist section F is mostly its job).

## 4. Group by root cause

Before ranking, merge findings that share a cause. Six panels with the same wrong header height are **one** finding listing six locations. If the cause is a primitive, pattern or token, the fix goes there, not at each call site; say so. A finding that only exists because of another one (an alignment bug caused by a wrong control height) folds into its cause.

## 5. Report

One table, most severe first:

| Severity | Domain | Root cause | Where | Fix |
|---|---|---|---|---|
| blocker / major / minor / nit | A–F | one sentence | every `file:line` or route + viewport it affects | the concrete change, at the level where the cause lives |

- **blocker:** broken layout, unreadable contrast, inaccessible control, action in an unlabeled tenant or environment, data shown as empty when the fetch failed.
- **major:** a non-negotiable from AGENTS.md broken, a missing state, a primitive restyled at the call site, an AI tell.
- **minor:** inconsistency with `/design`, copy that misses the voice, spacing off rhythm.
- **nit:** polish.

Then a **fix order**, highest impact and lowest risk first. System-level causes go before call-site ones because they fix many findings at once:

1. Type and tokens (font, type scale, ink, radius, shadows)
2. Color and surfaces
3. Interaction states (hover, focus, active, disabled)
4. Layout and alignment
5. Motion
6. Component misuse (wrong primitive, restyled primitive)
7. Empty, loading and error states
8. Copy and demo data
9. Type-scale polish

End with: counts per severity, the domains with no findings, what was verified visually, and what wasn't checked.
