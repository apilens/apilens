# Auth, onboarding and 2FA: implementation tasks (from the Figma design)

**Design source:** Figma file `3l2Rg6sLHuIB8eOZ0Jw9Lj`, page **6.1 Auth flow**.
Open any screen as `https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=<id with - instead of :>`.
For example, `78:557` → `?node-id=78-557`.

**Base branch:** `main-sandbox`. Code citations below are against `origin/main-sandbox` @ `1538f8dd`.

**How to use this file:** do the tasks **in order**, one task = one branch = one PR into `main-sandbox`.
Each task lists:
- the screens it implements;
- the code it touches;
- UI and backend effort;
- the commits to make;
- the PR text.

Effort scale: **S** = up to half a day, **M** = 1–2 days, **L** = 3+ days, **—** = none.

---

## Rules for every task

1. **Setup**
   - Branch from fresh `origin/main-sandbox` in its own worktree (`git worktree add ../apilens-tNN -b <branch> origin/main-sandbox`).
   - Never work in a checkout another session is using.
2. **Read the design first.** Use the Figma MCP:
   - `get_screenshot` for every listed screen;
   - `get_design_context` for exact spacing and copy when needed.

   Screen copy in Figma is the source of truth unless the task says otherwise. Each screen's caption, above the frame, explains the behaviour.
3. **Look**
   - Reuse the existing onboarding components in `apps/ui/src/components/onboarding/*` and the tokens in `apps/ui/src/styles/tokens.css`.
   - No new colours: only tokens.
   - Spacing rule: heading →8→ lead →32→ first control; field →8→ helper →16→ next; 32 before the primary button; button →16→ quiet action.
4. **Gates before every commit**
   - `pnpm -C apps/ui exec tsc --noEmit`
   - `pnpm -C apps/ui exec biome check`
   - `pnpm -C apps/ui exec vitest run <touched tests>`
   - `go test ./internal/...` for backend tasks
   - No Playwright / browser e2e specs. Add unit tests next to the code (`*.test.ts`, `*_test.go`).
5. **Migrations** go in `internal/migration` with the next number. Never edit an applied one.
6. **Data**
   - Never send real email in tests or demos; use `@example.com` / `@acme.dev`.
   - Never name third-party monitoring vendors in code, commits, PRs or docs.
7. **Commits**
   - Conventional commits (`feat(ui):`, `feat(identity):`, `fix(...)`, `test(...)`, `docs(...)`).
   - One logical change each.
   - End each commit with the attribution line your harness gives you.
8. **PR**
   - Title = the task's PR title.
   - Body = the task's PR body, plus a `## Screens` list of Figma links, a `## Test plan` with the gates you ran, and screenshots of the built UI next to the Figma frame.
   - End with the attribution line your harness gives you.
9. **Proposed items:** if a task depends on an **open decision** (section D), build the recommended default and say so in the PR.

## D · Open decisions (defaults in bold; the owner can overrule)

| # | Decision | Affects | Default |
|---|---|---|---|
| D1 | Sign up with an address that already has an account | G7 `119:11544`: say "You already have an account" (reveals that the account exists) **or** keep today's silent sign-in | **Show it** (design) |
| D2 | "Keep me signed in" checkbox | V12 `115:2980` | **Wire it** (unchecked = 24 h session) |
| D3 | View backup codes again | `115:24618` | **Drop View; Regenerate only** (codes are stored hashed) |
| D4 | Trust this browser for 30 days | T12 `113:3301` | **Build it** after T19 |
| D5 | Several remembered accounts on one device | E1/E2 `115:20864`, `115:20940` | **Build it**, max 3 |
| D6 | Account suspended state | F7 `115:21610` | **Skip** until an admin suspend feature exists |

---

## Task order at a glance

| # | Task | UI | Backend | Needs |
|---|---|---|---|---|
| 01 | Shared auth primitives | M | — | — |
| 02 | Sign in: identifier-first + passkey button | M | — | 01 |
| 03 | Sign up with names | M | S | 01 |
| 04 | Entry error states (email, rate limit, offline) | S | — | 02, 03 |
| 05 | SSO states | S | — | 02 |
| 06 | Passkey flows (every account, every device) | M | S | 02, 12 |
| 07 | Provider errors + sign-in notices | S | S | 02 |
| 08 | Account chooser: several accounts | M | — | 02, D5 |
| 09 | Sign up: existing address | S | S | 03, D1 |
| 10 | Email kept across Entry/Verify + deep links | S | — | 02 |
| 11 | Email-code API: honest answers | — | M | — |
| 12 | Verify code states | M | — | 01, 11 |
| 13 | Resend, help, change email | S | — | 12 |
| 14 | Keep me signed in | S | — | 12, D2 |
| 15 | Magic-link states + invitation accept | S | S | 12 |
| 16 | Verify tabs, timers and next-step routing | S | — | 12 |
| 17 | TOTP sign-in hardening (API) | — | M | — |
| 18 | 2FA code step states | M | — | 01, 17 |
| 19 | Try another way: backup codes + passkey | M | S | 18 |
| 20 | Trust this browser | S | M | 19, D4 |
| 21 | Recovery API gaps | — | M | — |
| 22 | Recovery screens | M | — | 21 |
| 23 | Security page + re-auth gate | M | S | 01 |
| 24 | Authenticator setup wizard | M | S | 23 |
| 25 | Backup codes in Settings | S | — | 24, D3 |
| 26 | Replace authenticator | S | M | 24 |
| 27 | Turn off 2FA | S | — | 23 |
| 28 | Passkeys management | S | — | 23 |
| 29 | Org "require 2FA" policy (API) | — | L | 17 |
| 30 | Org 2FA enforcement screens | M | — | 24, 29 |
| 31 | Invitation API answers | — | M | — |
| 32 | Invitation page states | M | — | 31 |
| 33 | Welcome step states | S | — | 31 |
| 34 | Org address API (suggestions, reserved, restore) | — | M | — |
| 35 | Name your organization states | M | — | 34 |
| 36 | Invite your team | M | S | 35 |
| 37 | Docs | S | — | all |

---

## 01 · Shared auth primitives

- **Screens:** components board `74:103`, plus their use in:
  - `78:614` Verify · code
  - `87:1065` Verify · wrong code
  - `113:2737` V5 · locked
  - `115:3660` A5 · countdown
- **Code:**
  - `apps/ui/src/components/onboarding/ob.tsx`, `ob.css`
  - code-box input in `verify.tsx` / `two-factor.tsx`
- **Effort:** UI M · Backend —
- **Do:**
  - **One `CodeBoxes` component** with states empty/typing/filled/error/locked:
    - shake on error, then clear and refocus;
    - paste strips non-digits;
    - submits by itself on the 6th digit.
    - Replace the duplicated logic in verify and two-factor.
  - **`useRetryAfter(seconds)` hook:** a live countdown for 429s that re-enables the control at 0.
  - **`Notice`** with tones info/warn/error and dismiss (×).
  - **Busy primary button:** label stays, spinner, no double submit.
  - **`QuietAction`** ("Lead + link" on one baseline).
  - **Spacing:** apply the spacing rule from Rules §3 as CSS variables in `ob.css`.
- **Tests:** CodeBoxes paste and normalise; countdown reaches 0.
- **Branch:** `feat/auth-t01-primitives`
- **Commits:**
  1. `feat(ui): shared CodeBoxes with paste, auto-submit and locked state`
  2. `feat(ui): useRetryAfter countdown for rate-limited auth actions`
  3. `refactor(ui): verify and two-factor use the shared code boxes`
  4. `style(ui): one spacing scale for auth columns`
- **PR:** `feat(ui): shared primitives for the auth screens`
  > Adds the building blocks the redesigned auth flow uses everywhere: code boxes with paste, auto-submit, error shake and locked state; a retry-after countdown; notices; busy buttons; quiet actions; and one spacing scale. Verify and two-factor now share the code boxes. No visible flow change beyond spacing.

## 02 · Sign in: identifier-first with passkey button

- **Screens:**
  - `78:557` Sign in
  - `76:86` Sign in · SSO domain
  - `115:5914` C1 autofill
  - `115:6310` C7 no WebAuthn
  - `115:11635` D6 Google not configured
- **Code:**
  - `components/onboarding/sign-in.tsx` (today: Google/SSO first, lines 388-400)
  - `app/(auth)/sign-in/page.tsx`
  - `components/onboarding/sso.tsx` (350 ms domain lookup)
- **Effort:** UI M · Backend —
- **Do:**
  - **Layout:** heading "Sign in to APILens" → Work email (passkeys still offered in its autofill) → primary **Continue** → "or" → secondary **Sign in with a passkey** (key icon; hidden without WebAuthn) → **Continue with Google** (hidden when Google is not configured) → "New to APILens? Create an account".
  - **No badge:** the old in-field "Passkey" badge is gone; people found it unclear.
  - **SSO:** no SSO button. When the domain lookup finds SSO, switch to the `76:86` layout: note + "Continue with SSO" + "Email me a code instead".
  - **Never** ask for a name on sign in.
- **Tests:** render with and without Google; with and without WebAuthn; SSO domain switch.
- **Branch:** `feat/auth-t02-sign-in`
- **Commits:**
  1. `feat(ui): identifier-first sign in with Google below "or"`
  2. `feat(ui): sign in with a passkey button below "or"`
  3. `feat(ui): switch to the SSO layout when the domain enforces it`
- **PR:** `feat(ui): identifier-first sign in`
  > Sign in now starts with the email field, then Continue, then "Sign in with a passkey" and Google below "or". SSO appears only when the typed domain has it. Matches Figma 78:557 and 76:86.

## 03 · Sign up with first and last name

- **Screens:**
  - `87:1008` Sign up
  - `115:21763` G1
  - `115:21691` G2
  - `119:11312` G5 first name missing
  - `119:11395` G6 name too long
  - `94:1102` Verify · code (new account)
  - `78:685` Name (only for accounts that still have no name)
- **Code:**
  - `components/onboarding/sign-in.tsx` (sign-up mode, 344-366)
  - `app/(auth)/sign-up/page.tsx`
  - `app/(auth)/verify/actions.ts`
  - `internal/identity/email_start.go`, `email_verify.go`
- **Effort:** UI M · Backend S
- **Do:**
  - **UI:** First name + Last name side by side, then Work email, then "Create account", "or", Google, "Already have an account? Sign in", and the terms line.
  - **Validation:** first name required; each name ≤100 characters after trimming.
  - **Backend:** accept `first_name`/`last_name` on email start with intent `signup`; store them with the pending code and set them on the user when the code verifies. The Name step (`78:685`) is then skipped.
- **Tests:**
  - Go: names persisted on verify and ignored for existing users.
  - UI: validation.
- **Branch:** `feat/auth-t03-sign-up-names`
- **Commits:**
  1. `feat(identity): carry sign-up names through the email code`
  2. `feat(ui): sign up asks first and last name`
  3. `test(identity): names applied only when the account is created`
- **PR:** `feat: sign up asks for your name up front`
  > Sign up collects first and last name with the work email, and identity applies them when the code creates the account. New users no longer hit the separate name step. Figma 87:1008, G5, G6.

## 04 · Entry error states

- **Screens:**
  - `115:3456` A1 · empty
  - `115:3523` A2 · not an email
  - `115:3590` A3 · domain typo
  - `115:3386` A4 · sending
  - `115:3660` A5 · too many attempts
  - `115:3729` A6 · offline
  - `115:3796` A7 · server error
  - `115:21832` G3, `115:21903` G4 (same states on sign up)
- **Code:**
  - `sign-in.tsx:35` (regex), `138, 414-432` (typo)
  - `lib/email-start.ts:83-113`
- **Effort:** UI S · Backend —
- **Do:** match each screen's copy and field state. A5 uses `useRetryAfter`. The address is never cleared.
- **Branch:** `feat/auth-t04-entry-errors`
- **Commits:**
  1. `feat(ui): entry validation and typo suggestion per design`
  2. `feat(ui): rate-limit countdown and offline/server errors on sign in and sign up`
- **PR:** `feat(ui): every error state on sign in and sign up`
  > Empty, invalid, typo, rate-limited (live countdown), offline and server-error states for sign in and sign up, as in Figma A1–A7 and G3–G4.

## 05 · SSO states

- **Screens:**
  - `115:4522` B1
  - `115:4594` B2
  - `115:4673` B3 (identity provider or Google failed)
  - `76:242` SSO page
  - `115:4795` B4, `115:4752` B5, `115:4838` B6, `115:4881` B7
- **Code:**
  - `sso.tsx`, `lib/sso.ts:93-95`
  - `app/(auth)/sign-in-sso/page.tsx`
  - `sign-in-notice.ts:50-53`
- **Effort:** UI S · Backend —
- **Branch:** `feat/auth-t05-sso-states`
- **Commits:**
  1. `feat(ui): SSO enforced and sso_required states on sign in`
  2. `feat(ui): SSO page empty, no-connection, lookup-failed and redirecting states`
- **PR:** `feat(ui): single sign-on states`
  > Covers enforced SSO (found by lookup or refused on send), a failed provider return, and the four /sign-in-sso states. Figma B1–B7.

## 06 · Passkey flows (every account, every device)

- **Screens:** section **1c · Passkeys — every flow**, plus cases table "Passkey cases":
  - `176:10681` K1 button → pick an account (sheet lists every account's passkeys)
  - `176:10769` K2 phone / security key (QR)
  - `176:10842` K3 cancelled from the button
  - `176:10906` K4 remembered passkey: Continue opens it, no code sent, only when that passkey is stored on this device (else the code); K4b on Chrome 149+ asks the browser (Immediate UI mode)
  - `176:10982` K5 cancelled after Continue: "We haven't sent a code yet"
  - `176:11050` K6 typed one account, picked another's passkey
  - `176:11101` K7 SSO-enforced domain
  - `176:11175` K8 "Use a passkey instead" on Verify
  - `176:11264` K9 cancelled on Verify
  - `176:11337`–`176:11440` K10–K13 offer a passkey after a code sign-in
  - existing `115:5997` C2, `115:6122` C4, `115:6189` C5, `115:6256` C6, `115:6310` C7
- **Code:**
  - `sign-in.tsx:119-189, 233-277` (passkey-first only for a remembered passkey account; cancel sends a code today)
  - `lib/auth/passkeys.ts:48-50, 204-241`
  - `components/onboarding/verify.tsx` (no passkey button today; only via Try another way)
  - `internal/identity/passkey_login.go:51, 114-129, 138-159` (email hint narrows allowCredentials; passkey skips 2FA; **no SSO check**)
  - `lib/auth/passkey-register.ts` (reuse for the post-sign-in offer)
- **Effort:** UI M · Backend S
- **Do:**
  - **Button:** "Sign in with a passkey" starts a discoverable (no email) WebAuthn get over the Sign in page. The browser lists every account's passkeys on this device.
  - **Continue:** only for an account this browser remembers signing in with a passkey, open that account's passkey (email hint) instead of sending a code. **Never** send the code while a passkey prompt is open.
  - **Cancel:**
    - After the button: notice, nothing sent (K3).
    - After Continue: "Passkey cancelled. We haven't sent a code yet." with Email me a code / Try the passkey again (K5). This replaces today's auto-send.
  - **Account mismatch:** if a typed email differs from the account the passkey signed in, show K6 and let the person choose.
    - **Backend:** when verify's account ≠ the email hint, return `passkey_account_mismatch` with a short-lived pending token instead of a session. `confirm` issues the session.
  - **Verify page:** show "Use a passkey instead" when WebAuthn exists (K8). Cancel keeps the code (K9). Point Try another way's passkey row at the same action.
  - **SSO:** **backend:** passkey verify refuses accounts on SSO-enforced domains with `sso_required` (K7).
  - **Offer a passkey:** after an email-code sign-in, show K10 once per device when WebAuthn exists and the account has no passkey here. "Not now" is remembered for 30 days in localStorage. Register with the existing ceremony (K11–K13).
  - **Keep:** C4 (forget unknown via Signal API), C5, C6, C7.
  - **Privacy:** Continue must never reveal whether an address has passkeys (passkey-first only from device memory).
- **Tests:**
  - UI: cancel never sends a code; mismatch path; button hidden without WebAuthn; offer shown once.
  - Go: mismatch pending token; SSO refusal.
- **Branch:** `feat/auth-t06-passkeys`
- **Commits:**
  1. `feat(ui): sign in with a passkey button for any account on the device`
  2. `fix(ui): cancelling a passkey no longer sends a code by itself`
  3. `feat(identity): confirm before signing in a different account's passkey`
  4. `fix(identity): passkeys respect SSO-enforced domains`
  5. `feat(ui): use a passkey from the code page`
  6. `feat(ui): offer a passkey after an email-code sign-in`
- **PR:** `feat: clear passkey sign-in for every account`
  > Passkeys were hard to find: an unclear badge, then a code page, then Try another way. Now:
  > - Sign in has a clear "Sign in with a passkey" button that lists every account's passkeys on the device.
  > - A remembered passkey account opens its passkey straight from Continue, and no code is sent while a prompt is open.
  > - The code page offers the passkey directly.
  > - Picking another account's passkey asks first.
  > - SSO-enforced domains can't be bypassed with a passkey.
  > - People without a passkey are offered one once.
  >
  > Figma 1c K1–K13.

## 07 · Provider errors and sign-in notices

- **Screens:**
  - `115:11270` D1
  - `115:11415` D3
  - `115:11490` D4
  - `115:11565` D5
  - `115:21146`…`115:21531` F1–F6 (F7 skipped per D6)
- **Code:**
  - `lib/sign-in-notice.ts:21-79`, `sign-in-notice.tsx:16-23`
  - `internal/identity/google.go:229-308`
  - `users/users.go:106-135`
- **Effort:** UI S · Backend S
- **Do:**
  - **UI:** notice copy and tones exactly per screen, above the sign-in form; dismiss clears the query string.
  - **Backend:**
    - Make the Google path refuse accounts in their deletion grace period with `account_deleting` (F6 is unreachable today).
    - Either send `oauth_identity_taken` or delete its dead UI copy.
- **Branch:** `feat/auth-t07-notices`
- **Commits:**
  1. `fix(identity): Google sign-in honours the account deletion grace period`
  2. `feat(ui): sign-in notices and provider errors per design`
- **PR:** `feat: sign-in notices and provider errors`
  > Every `?reason=` and `?error=` notice now matches the design. Google sign-in now refuses an account scheduled for deletion, which made F6 reachable. Figma D1–D5, F1–F6.

## 08 · Account chooser with several accounts (D5)

- **Screens:**
  - `76:134` Account chooser
  - `115:20864` E1
  - `115:20940` E2
  - `115:21019` E3
  - `115:21083` E4
- **Code:**
  - `lib/remembered-account.ts:11,38-52`
  - `sign-in.tsx:282-334`
- **Effort:** UI M · Backend —
- **Do:**
  - Store up to 3 accounts, newest first.
  - "Remove from this device" per account.
  - "Use another account".
  - Notice above the list.
  - 429 countdown under the list.
- **Branch:** `feat/auth-t08-account-chooser`
- **Commits:**
  1. `feat(ui): remember up to three accounts per device`
  2. `feat(ui): remove an account from this device`
- **PR:** `feat(ui): account chooser for several accounts`
  > A device can remember up to three accounts and forget any of them without signing out elsewhere. Figma E1–E4.

## 09 · Sign up with an existing address (D1)

- **Screens:** `119:11544` G7, `119:11478` G8 (Sign in with the email kept)
- **Code:**
  - `email_start.go:89,129-133` (always 200 today)
  - `sign-in.tsx:57-67`
- **Effort:** UI S · Backend S
- **Do:**
  - **Backend:** for intent `signup`, answer `409 account_exists` (rate-limited like start) instead of sending a code.
  - **UI:** show the G7 error with "Sign in instead" → G8 with the email prefilled.
  - Mention the enumeration trade-off in the PR.
- **Branch:** `feat/auth-t09-existing-account`
- **Commits:**
  1. `feat(identity): sign-up start reports an existing account`
  2. `feat(ui): offer sign in when the address already has an account`
- **PR:** `feat: tell people they already have an account`
  > Sign up with an address that already has an account now says so and offers sign in with the email kept (decision D1). This reveals that an account exists for that address; the endpoint keeps the start rate limits. Figma G7, G8.

## 10 · Email kept across Entry and Verify, deep links

- **Screens:**
  - `119:11478` G8
  - `115:22039` H2 (from an invitation)
  - Entry routing table `115:26539`
- **Code:**
  - `sign-in.tsx:38-53,103,247` (sessionStorage draft)
  - `verify.tsx:235` (Change link drops the address)
  - `lib/safe-next.ts`, `auth-gate.ts:107-117`
  - `lib/invited-hint.ts`
- **Effort:** UI S · Backend —
- **Do:**
  - Verify's "Change" goes to `/sign-in?email=…&next=…`; sign in prefills the email from `?email=`.
  - Back from Verify keeps the address.
  - A deep link while signed out lands on `next` after sign-in.
  - Cover every row of `115:26539` with unit tests of the gate and route helpers.
- **Branch:** `feat/auth-t10-email-kept`
- **Commits:**
  1. `feat(ui): keep the typed email when changing it from Verify`
  2. `test(ui): entry routing table cases`
- **PR:** `feat(ui): keep the email and next across sign in and verify`
  > Changing the email from Verify, or going back, opens sign in with the address filled in; deep links still land where they pointed. Tests cover the Entry routing table (Figma 115:26539).

## 11 · Email-code API: honest answers

- **Screens:**
  - `113:2676` V4 last attempt
  - `113:2737` V5 locked
  - `113:2863` V7 old code
  - `115:3927` V14 used elsewhere
  - `115:2734` V8 new code sent
- **Code:**
  - `internal/identity/emailauth/emailauth.go:46,51,223-225,284-299`
  - `email_start.go:29-32,186-200`
  - `email_verify.go:123-129`
- **Effort:** UI — · Backend M
- **Do:**
  - `invalid_code` responses include `attempts_left`, counted on the server so a refresh can't reset it.
  - A new reason `code_used` for a code spent by the magic link or superseded by a resend.
  - Resend inside the 30 s cooldown answers `429` with `retry_after` instead of a silent 200.
  - Update the OpenAPI spec `api/openapi/apilens.v1.json`.
- **Branch:** `feat/identity-t11-email-code-answers`
- **Commits:**
  1. `feat(identity): return attempts_left with invalid_code`
  2. `feat(identity): code_used for spent or superseded email codes`
  3. `fix(identity): resend inside the cooldown answers 429 with retry_after`
  4. `docs(api): document the new email-code fields`
- **PR:** `feat(identity): email-code answers the UI can trust`
  > The verify page can now show the real attempts left after a refresh, tell a used code from a wrong one, and never claim a new code was sent when it wasn't. Unblocks Figma V4, V5, V7, V8, V14.

## 12 · Verify code states

- **Screens:**
  - `78:614` Verify · code (says **15 minutes**)
  - `87:1065` wrong code
  - `87:1140` busy
  - `113:2534` V2 pasted
  - `113:2676` V4
  - `113:2737` V5
  - `113:2794` V6 expired
  - `113:2863` V7
  - `115:3927` V14
  - `115:4944` V17 offline
  - `115:5016` V18 server error
  - `115:5087` V19 rate-limited checks
- **Code:**
  - `components/onboarding/verify.tsx:101-136,219-226,286`
  - `lib/email-verify.ts:99-145`
- **Effort:** UI M · Backend —
- **Branch:** `feat/auth-t12-verify-states`
- **Commits:**
  1. `feat(ui): verify uses server attempts and shows the last-attempt warning`
  2. `feat(ui): locked, expired, old-code and used-elsewhere states on verify`
  3. `feat(ui): offline, server and rate-limit states on verify`
- **PR:** `feat(ui): every verify code state`
  > Verify now covers every case in the design, using the new identity answers: paste, last attempt, locked, expired, old code after a resend, used elsewhere, offline, server error and rate limit. Figma V2–V19.

## 13 · Resend, help and change email

- **Screens:**
  - `115:2734` V8
  - `115:2798` V9
  - `115:2859` V10 didn't get the email
  - `94:1042` Verify · try another way
- **Code:** `verify.tsx:151-176,235`
- **Effort:** UI S · Backend —
- **Do:**
  - After one resend, "Still nothing? Get help" opens V10 (spam, typo, other ways in).
  - Try another way lists: a new code, a passkey, a different email.
- **Branch:** `feat/auth-t13-resend-help`
- **Commits:**
  1. `feat(ui): resend confirmation and rate limit on verify`
  2. `feat(ui): didn't-get-the-email help and try another way`
- **PR:** `feat(ui): resend, help and other ways in on verify`
  > Adds the resend confirmation and rate-limit state, a help screen for missing emails, and the "Try another way" list. Figma V8–V10, 94:1042.

## 14 · Keep me signed in (D2)

- **Screens:** `115:2980` V12, `78:614`
- **Code:**
  - `verify.tsx:112` and `lib/magic-link.ts:39-40` (always `remember: true`, #322)
  - `email_link.go:28`
- **Effort:** UI S · Backend —
- **Branch:** `feat/auth-t14-remember`
- **Commits:**
  1. `fix(ui): send the remember choice instead of always true`
- **PR:** `fix(ui): "Keep me signed in" now works`
  > The checkbox was ignored and every sign-in got 30 days. Unchecked now gives a 24-hour session, as identity already supports. Closes #322. Figma V12.

## 15 · Magic link states and invitation accept

- **Screens:**
  - `115:3889` V13
  - `115:3996` V15
  - `115:4048` V16
  - `76:468` Magic link · expired
  - `76:512` Already signed in
  - `115:6886` V25, `115:6962` V26
- **Code:**
  - `lib/magic-link.ts:46-52,132-226`
  - `components/onboarding/link-landing.tsx:34-169`
  - `lib/invite-accept.ts`
- **Effort:** UI S · Backend S
- **Do:**
  - The link swap calls `acceptedLanding` when `next` is an invitation, the same as the code route.
  - Busy screens for opening and switching.
  - `?link=error` screen with "Enter the code instead".
- **Branch:** `feat/auth-t15-magic-link`
- **Commits:**
  1. `fix(ui): magic link accepts a pending invitation like the code does`
  2. `feat(ui): magic-link opening, switching and could-not-check states`
- **PR:** `feat(ui): magic-link states and invitation accept`
  > Signing in by link now accepts an invitation in `next`, as the code route already does. Adds the opening, switching and link-error states. Figma V13–V16, V25–V26.

## 16 · Verify tabs, timers and next-step routing

- **Screens:**
  - `115:5160` V20 tab left open
  - `115:5227` V21 signed in in another tab
  - `113:2606` V3 signed in
  - `115:6674` V22 → 2FA
  - `115:6746` V23 → new account
  - Verify routing `115:11040`
- **Code:**
  - `lib/leave-flow.ts`, `components/onboarding/fresh.tsx`
  - `lib/auth-gate.ts:35-41,86-105`
  - `lib/remembered-account.ts` (`recordEmailSignIn` storage event)
- **Effort:** UI S · Backend —
- **Do:**
  - On `visibilitychange`, show V20 when more than 15 minutes have passed since the page loaded or the last resend.
  - Listen to the `storage` event for a sign-in in another tab, and show V21.
  - Unit-test the routing-table rows.
- **Branch:** `feat/auth-t16-verify-routing`
- **Commits:**
  1. `feat(ui): warn when a verify tab comes back after the code expired`
  2. `feat(ui): notice a sign-in finished in another tab`
  3. `test(ui): verify routing table cases`
- **PR:** `feat(ui): verify handles stale tabs and other tabs`
  > A tab left open past the code's life says so up front, and a tab where another tab already signed in offers to continue. Tests cover the Verify routing table. Figma V20, V21, 115:11040.

## 17 · TOTP sign-in hardening (API)

- **Screens:**
  - `113:3000` T6 code already used
  - `114:2278` W4 backup code already used
  - `114:2322` W5, `114:2353` W6 (needs the remaining count)
  - `113:3271` T11 timed out on load
- **Code:**
  - `internal/identity/twofactor/twofactor.go:56-71`
  - `manage.go:244-253` (no replay check)
  - `twofactor/signin.go:47-49`
  - `twofactor_exchange.go:42-107`
  - `preauth.go:27`
- **Effort:** UI — · Backend M
- **Do:**
  - **Replay check:** store the last accepted TOTP step per user and refuse reuse with `code_used`. A refused reuse counts as an attempt.
  - **Spent backup code:** a new reason `backup_code_used`.
  - **Exchange response** includes `backup_codes_remaining` when a backup code was used.
  - **`GET /auth/2fa/status`** (pre-auth cookie) answers `active | expired` so the page can check on load.
  - **Migration** for the last-used step.
- **Branch:** `feat/identity-t17-totp-hardening`
- **Commits:**
  1. `feat(identity): refuse a TOTP code that already signed in`
  2. `feat(identity): backup_code_used reason and remaining count on exchange`
  3. `feat(identity): pre-auth status endpoint for the 2FA page`
  4. `test(identity): replay, spent backup code and expired pre-auth`
- **PR:** `feat(identity): harden the two-factor sign-in step`
  > Closes a replay gap (a TOTP code could sign in twice within its window). Also tells a spent backup code from a wrong one, returns how many backup codes are left, and lets the 2FA page check whether its sign-in has expired before showing the form.

## 18 · 2FA code step states

- **Screens:**
  - `77:305` 2FA · authenticator
  - `113:2121` T2
  - `113:2178` T3
  - `113:2235` T4
  - `113:2936` T5 clock off
  - `113:3000` T6
  - `113:3057` T7
  - `113:3113` T8
  - `113:3169` T9 locked
  - `113:3220` T10 timed out
  - `113:3271` T11
- **Code:**
  - `components/onboarding/two-factor.tsx:64-97,240-246`
  - `lib/two-factor.ts:8-121`
  - `app/(auth)/auth/2fa/page.tsx`
- **Effort:** UI M · Backend —
- **Do:**
  - Clock hint after 2 wrong codes in a row.
  - Last-attempt warning pointing at backup codes.
  - Check the status on load (T11).
- **Branch:** `feat/auth-t18-2fa-states`
- **Commits:**
  1. `feat(ui): 2FA wrong, last-attempt and clock-hint states`
  2. `feat(ui): 2FA used-code, offline and server states`
  3. `feat(ui): 2FA page checks for an expired sign-in on load`
- **PR:** `feat(ui): every state of the two-factor code step`
  > The 2FA step now warns before the last attempt, hints at a wrong phone clock, explains a reused code, and no longer shows a dead form after the 5-minute window. Figma T2–T11.

## 19 · Try another way: backup codes and passkey

- **Screens:**
  - `114:2083` 2FA · try another way
  - `114:2188` W2
  - `114:2235` W3
  - `114:2278` W4
  - `114:2322` W5
  - `114:2353` W6
  - `115:3073` P1
  - `115:3109` P2
  - `115:3150` P3
- **Code:**
  - `two-factor.tsx`
  - `internal/identity/passkey_login.go:129`
  - `lib/two-factor-settings.ts:8` (LOW_BACKUP_CODES)
- **Effort:** UI M · Backend S
- **Do:**
  - **Options:** backup code, **Use a passkey**, "I lost access to everything" → Recovery · request `115:3196`, start over.
  - **Backend:** a passkey sign-in from the 2FA step clears the pre-auth cookie.
  - **Reminder:** with 3 or fewer backup codes left, or none, show W5/W6 once before landing.
- **Branch:** `feat/auth-t19-2fa-other-ways`
- **Commits:**
  1. `fix(identity): passkey sign-in clears a pending 2FA step`
  2. `feat(ui): try another way with backup code and passkey`
  3. `feat(ui): remind people when backup codes run low`
- **PR:** `feat: other ways through two-factor`
  > Adds passkey as a way through the 2FA step, distinct messages for wrong and spent backup codes, and a reminder when backup codes run low. Figma 114:2083, W2–W6, P1–P3.

## 20 · Trust this browser (D4)

- **Screens:** `113:3301` T12
- **Effort:** UI S · Backend M
- **Do:**
  - Trusted-device token (httpOnly cookie, hashed server-side, 30 days) that skips the second factor on this browser.
  - Cleared by recovery, by turning 2FA off and by "sign out everywhere".
  - Never offered when the org requires 2FA every time.
  - Migration.
- **Branch:** `feat/auth-t20-trusted-browser`
- **Commits:**
  1. `feat(identity): trusted-browser token for the second factor`
  2. `feat(ui): trust this browser for 30 days`
- **PR:** `feat: trust this browser for 30 days`
  > Optional: after a correct code, people can skip the second step on this browser for 30 days. Recovery, turning 2FA off and signing out everywhere clear the trust. Figma T12.

## 21 · Recovery API gaps

- **Screens:**
  - `115:4145` R6 ready (needs the email)
  - `115:4095` R5
  - `115:4442` R14
  - `115:4272` R9
- **Code:**
  - `internal/identity/recovery/recovery.go:50,150-323`
  - `internal/email/catalog.go:34-35` (template never sent)
  - `config.go:546,610-613`
- **Effort:** UI — · Backend M
- **Do:**
  - Job that sends `recovery_ready` at `ready_at`.
  - Refuse self-recovery on SSO-enforced domains.
  - After the first factor, expose that a recovery is pending.
  - Confirm returns a landing hint so the UI shows R9 instead of `/`.
- **Branch:** `feat/identity-t21-recovery`
- **Commits:**
  1. `feat(identity): email people when their recovery is ready`
  2. `feat(identity): SSO-managed accounts recover through their admin`
  3. `feat(identity): expose a pending recovery on the 2FA step`
- **PR:** `feat(identity): finish account recovery`
  > The "recovery ready" email was promised but never sent; it now goes out at ready_at. SSO-managed accounts are pointed to their admin, and the 2FA step can tell someone a recovery is pending.

## 22 · Recovery screens

- **Screens:**
  - `115:3196` Recovery · request
  - `115:3240` R2
  - `115:3286` R3
  - `115:3338` R4
  - `77:453` check inbox
  - `77:497` pending
  - `115:4095` R5
  - `115:4145` R6
  - `115:4190` R7
  - `115:4237` R8
  - `115:4272` R9
  - `115:4343` R11
  - `115:4377` R12
  - `77:542` cancel
  - `115:4412` R13
  - `115:4442` R14
  - routing `115:11711`
- **Code:**
  - `components/onboarding/recovery.tsx:83-409`
  - `lib/recovery.ts`, `recovery-client.ts:11,70`
- **Effort:** UI M · Backend —
- **Branch:** `feat/auth-t22-recovery-ui`
- **Commits:**
  1. `feat(ui): recovery request, sending, repeat and rate-limit states`
  2. `feat(ui): recovery ready, finishing and set-it-up-again landing`
  3. `feat(ui): recovery dead-link, cancelled and SSO-managed states`
- **PR:** `feat(ui): every account recovery state`
  > Covers the whole recovery journey: request, the 24-hour wait, ready, finishing, then landing on "set it up again". Also covers dead and cancelled links and SSO-managed accounts. Figma R2–R14.

## 23 · Security page and re-auth gate

- **Screens:**
  - `115:7062` 2FA off
  - `115:7361` 2FA on
  - `115:7692` low codes
  - `115:8034` none left
  - `115:8703` re-auth choose
  - `115:9030` passkey prompt
  - `115:9360` email code
  - `115:9689` wrong code
  - `115:10018` rate limited
  - `115:10349` couldn't load
  - `115:10680` 2FA on
  - `115:22201` couldn't start
  - `115:23534` too many attempts
- **Code:**
  - `components/account/two-factor-settings.tsx:390-407` (today "Sign in again" signs you out)
  - `components/reauth-dialog.tsx:223-226`
  - `internal/identity/reauth.go:93,110,223`
  - `twofactor.go:52`
- **Effort:** UI M · Backend S
- **Do:**
  - **Card rows:** "Authenticator app" (status badge) and "Backup codes N of 10 left" (warning at 3 or fewer).
  - **Re-auth:** Set up opens the shared re-auth dialog first, instead of failing with `reauth_required` and signing the user out.
  - **Backend:** rate limits on settings `/2fa/verify`, `/disable` and `/regenerate`.
- **Branch:** `feat/settings-t23-security-page`
- **Commits:**
  1. `feat(identity): rate-limit two-factor settings actions`
  2. `feat(ui): security page rows for authenticator and backup codes`
  3. `fix(ui): set up asks to confirm it's you instead of signing out`
- **PR:** `feat: security page and confirm-it's-you before changes`
  > Turning on 2FA no longer signs people out when their sign-in is older than 10 minutes. It asks them to confirm with a passkey or code first. The page shows authenticator and backup-code status, and the settings 2FA endpoints are now rate limited. Figma 115:7062–10680.

## 24 · Authenticator setup wizard

- **Screens:**
  - `115:17415` preparing
  - **`115:17730` scan QR**
  - `115:18369` enter code
  - `115:18712` wrong
  - `115:19059` expired/clock
  - `115:19413` checking
  - `115:19759` save backup codes
  - `115:20142` saved
  - `115:20525` turned on
  - `115:22530` started again
  - `115:22871` other tab
  - `115:23216` already on
  - `115:23881` server error
  - `115:24232` couldn't copy
- **Code:**
  - `two-factor-settings.tsx:159,301,308`
  - `app/settings/two-factor-actions.ts`
  - `twofactor.go:12-13,49-71,113`
- **Effort:** UI M · Backend S
- **Do:**
  - **Steps:** split into Scan → Enter code → Save codes. Step 3: Copy / Download .txt / Print; "I saved them" must be ticked before Done.
  - **Backend:** a distinct `pending_replaced` error when another tab restarted setup.
- **Branch:** `feat/settings-t24-authenticator-wizard`
- **Commits:**
  1. `feat(identity): pending_replaced when setup restarts elsewhere`
  2. `feat(ui): three-step authenticator setup`
  3. `feat(ui): setup error, restart and other-tab states`
- **PR:** `feat: three-step authenticator setup`
  > Setup is now Scan → Enter code → Save backup codes, with a manual key, a clock hint, Print, and clear restart and other-tab states. Figma 115:17415–24232.

## 25 · Backup codes in Settings (D3)

- **Screens:**
  - `115:25025` regenerate
  - `115:25406` wrong code
  - `115:25791` new codes
  - `115:26206` saved
  - (drop View `115:24618` per D3)
- **Code:**
  - `two-factor-settings.tsx:597-619`
  - `manage.go:157-163`
- **Effort:** UI S · Backend —
- **Branch:** `feat/settings-t25-backup-codes`
- **Commits:**
  1. `feat(ui): regenerate backup codes per design`
- **PR:** `feat(ui): regenerate backup codes`
  > Regenerating backup codes warns that the old codes stop working, needs a fresh authenticator code, and locks the dialog until the new codes are saved. Figma 115:25025–26206.

## 26 · Replace authenticator

- **Screens:**
  - `115:26657` confirm
  - `115:27023` new QR
  - `115:27396` new code
  - `115:27771` replaced
- **Code:** `twofactor.go:13` (`already_enabled` blocks this today)
- **Effort:** UI S · Backend M
- **Do:**
  - A second pending secret beside the confirmed one, swapped in on confirm. Backup codes are kept.
  - Audit `totp.replaced`.
  - New `security_change` email kind "authenticator replaced".
- **Branch:** `feat/settings-t26-replace-authenticator`
- **Commits:**
  1. `feat(identity): replace the authenticator without turning 2FA off`
  2. `feat(ui): replace authenticator flow`
- **PR:** `feat: replace your authenticator app`
  > Moving to a new phone no longer needs turning 2FA off and on. Confirm, scan the new QR, enter a code, and the old app stops working at once; backup codes are kept. Figma 115:26657–27771.

## 27 · Turn off 2FA

- **Screens:**
  - `115:28107` confirm
  - `115:28492` with backup code
  - `115:28867` wrong backup code
  - `115:29601` turned off
- **Code:**
  - `manage.go:8-13,92-155`
  - `two-factor-settings.tsx:515`
- **Effort:** UI S · Backend —
- **Branch:** `feat/settings-t27-turn-off`
- **Commits:**
  1. `feat(ui): turn off 2FA with a code or backup code`
- **PR:** `feat(ui): turn off two-factor`
  > Turning 2FA off asks for a current code or a backup code, says other devices stay signed in, and confirms with a toast. Figma 115:28107–29601.

## 28 · Passkeys management

- **Screens:**
  - `116:9697` empty
  - `116:9943` prompt
  - `116:10295` name it
  - `116:10996` already on device
  - `116:11338` rename
  - `116:11689` remove
  - `116:12033` removed
  - `116:12629` unsupported
  - `116:12971` network
- **Code:**
  - `components/security/passkeys.tsx`
  - `lib/passkey-settings.ts:76-97`
  - `lib/auth/passkey-register.ts:139`
- **Effort:** UI S · Backend —
- **Branch:** `feat/settings-t28-passkeys`
- **Commits:**
  1. `feat(ui): passkey list states per design`
- **PR:** `feat(ui): passkey management states`
  > Aligns the passkey list with the design: empty, add and name, already on this device, rename, remove, unsupported browser and network error.

## 29 · Org "require 2FA" policy (API)

- **Screens** (backend for): `115:8368`, `115:29242`, `116:12349`, `115:4481`, `117:10919`, `115:4303`
- **Code:**
  - `internal/identity/errors.go:48` (`two_factor_required` already defined)
  - org settings in `internal/controlplane/orgs`
  - authz policies
- **Effort:** UI — · Backend L
- **Do:**
  - Org setting `require_two_factor` (migration + API, owner/admin only).
  - After sign-in, a member of a requiring org without 2FA gets a restricted session that only allows setup.
  - Turning 2FA off and removing the last factor are refused with `two_factor_required`.
  - Audit events.
  - **No org settings UI is designed yet.** Expose the API only and flag the toggle UI as a follow-up.
- **Branch:** `feat/identity-t29-org-require-2fa`
- **Commits:**
  1. `feat(orgs): require_two_factor setting`
  2. `feat(identity): restricted session until required 2FA is set up`
  3. `feat(identity): block removing the last factor when the org requires 2FA`
  4. `test(identity): org two-factor enforcement`
- **PR:** `feat: organizations can require two-factor`
  > Adds an org policy that requires two-factor. Members without it can only set it up after signing in, and nobody in a requiring org can turn it off or remove their last factor. API only; the settings toggle UI is a follow-up.

## 30 · Org 2FA enforcement screens

- **Screens:**
  - `115:4481` O1 "Acme requires two-step verification"
  - `117:10919`, `117:10968`, `117:11018`, `117:11080` (required setup, full screen)
  - `115:8368` org badge
  - `115:29242` turn-off blocked
  - `116:12349` remove blocked
  - `115:4303` R10
- **Effort:** UI M · Backend —
- **Branch:** `feat/auth-t30-org-2fa-ui`
- **Commits:**
  1. `feat(ui): required two-step setup after sign-in`
  2. `feat(ui): show org 2FA requirement in security settings`
- **PR:** `feat(ui): org two-factor requirement screens`
  > When an org requires two-factor, members without it see the requirement screen and a full-screen setup before the app. Settings shows the policy and explains why turning off or removing the last factor is blocked.

## 31 · Invitation API answers

- **Screens** (backend for): `104:1526` I7, `104:1568` I8, `104:1663` I10, `104:1706` I11, `104:1735` I12, `104:1770` I13, `104:1863` I16, `104:1477` I6
- **Code:**
  - `internal/controlplane/orgs/invitation_accept.go:89,159,196-308`
  - `store/queries/invitations.sql:22,76-80`
  - `api/invitation_links.go:36`
  - `access/manage.go:119-125`
- **Effort:** UI — · Backend M
- **Do:**
  - **Lookup reasons:** `invite_accepted` (with `accepted_by_you` when the session matches), `invite_revoked`, `invite_replaced`, `org_deleted`, `invite_malformed`.
  - **Accept:**
    - returns `already_member` with the kept role;
    - respects the project member cap and returns the skipped projects;
    - distinguishes `email_unverified` from a mismatch.
  - **Already a member:** pending invitations to orgs the user already belongs to are auto-accepted.
- **Branch:** `feat/orgs-t31-invitation-answers`
- **Commits:**
  1. `feat(orgs): invitation lookup tells accepted, revoked, replaced and deleted apart`
  2. `feat(orgs): accept reports existing membership and skipped full projects`
  3. `fix(orgs): accepting respects the project member limit`
  4. `fix(orgs): close invitations for people who are already members`
- **PR:** `feat(orgs): invitation answers the UI can explain`
  > The invite page could only say "expired" or "not found". Lookup and accept now say exactly what happened. Accepting also no longer bypasses the project member limit.

## 32 · Invitation page states

- **Screens:**
  - `104:1212` I1 … `104:1863` I16 (all 16)
  - routing `105:1640`
- **Code:**
  - `app/(auth)/invite/[token]/page.tsx`
  - `components/onboarding/invite.tsx`
  - `lib/invitations.ts:99-198`
  - `auth-gate.ts:112` (keep `next` for `/onboarding/name`)
  - 2FA / passkey / magic-link paths accept the invitation (`api/auth/2fa/exchange/route.ts`)
- **Effort:** UI M · Backend —
- **Branch:** `feat/auth-t32-invite-states`
- **Commits:**
  1. `feat(ui): invitation states for signed-in, wrong account and unverified`
  2. `feat(ui): already-member, already-joined and project-full outcomes`
  3. `feat(ui): expired, withdrawn, replaced, deleted, broken and rate-limited links`
  4. `fix(ui): every sign-in path accepts the invitation and keeps next`
- **PR:** `feat(ui): every invitation state`
  > The invite page now says exactly what happened in all 16 cases. Back after joining shows "You're in Acme" instead of "expired". Every sign-in path accepts the invitation. Figma I1–I16, routing 105:1640.

## 33 · Welcome step states

- **Screens:**
  - `77:758` Welcome · join
  - `105:1447` W1 invitation disappeared
  - `105:1498` W2 mixed list
  - `105:1544` W3 several invitations
  - `105:1590` W4 joining refused
  - `78:685` Name
- **Code:**
  - `components/onboarding/welcome.tsx:68,110,126-195`
  - `lib/join-org.ts:10` (stale "email domain" copy)
- **Effort:** UI S · Backend —
- **Branch:** `feat/auth-t33-welcome`
- **Commits:**
  1. `fix(ui): welcome falls back to creating when the last invitation disappears`
  2. `feat(ui): headings for mixed and several invitations`
  3. `fix(ui): drop the removed email-domain join copy`
- **PR:** `fix(ui): welcome step dead end and copy`
  > Fixes a dead end: an empty list with a disabled Join button once the last invitation disappeared. Also adds headings for mixed lists and removes the stale email-domain copy. Figma W1–W4.

## 34 · Org address API: suggestions, reserved words, restore

- **Screens** (backend for): `100:1340` O5, `100:1499` O7, `100:1578` O8, `100:1879` O13
- **Code:**
  - `apps/ui/src/lib/org-slug.ts:125`
  - slug availability handler in `internal/controlplane/orgs`
- **Effort:** UI — · Backend M
- **Do:**
  - **Availability:** for taken slugs, return up to 3 suggestions built from the email domain, team words and the user's name.
  - **Reserved words:** a server-side list (admin, api, app, www, settings, new, …).
  - **Restore:** return `yours_deleted` with a restore endpoint for the user's recently deleted org.
  - **Company domain:** return a `same_domain` hint when the owner's verified domain matches.
- **Branch:** `feat/orgs-t34-slug-api`
- **Commits:**
  1. `feat(orgs): suggestions and reserved words in slug availability`
  2. `feat(orgs): restore a recently deleted organization from the org step`
- **PR:** `feat(orgs): smarter organization addresses`
  > Availability now suggests real, meaningful addresses, blocks reserved words, recognises your own deleted org, and hints when colleagues on your domain already have the address.

## 35 · Name your organization states

- **Screens:** `100:1141` O1 … `100:2325` O21 (all 21). Suggestions are **badges with the address only**.
- **Code:**
  - `components/onboarding/welcome.tsx`, `welcome.css`
  - `lib/org-slug.ts`
  - `lib/create-scope.ts:45-47`
- **Effort:** UI M · Backend —
- **Branch:** `feat/auth-t35-org-step`
- **Commits:**
  1. `feat(ui): org address follows the name until edited`
  2. `feat(ui): taken, reserved and restore states with suggestion badges`
  3. `feat(ui): name length, script and error states on the org step`
- **PR:** `feat(ui): every state of naming your organization`
  > The org step covers all 21 designed states: address following the name, cleaning as you type, taken (suggestion badges), company-domain, restore, reserved, length limits, non-Latin names, offline and server errors. Figma O1–O21.

## 36 · Invite your team

- **Screens:**
  - `78:742` compact
  - `108:1666` needs attention
  - `98:1183` all people (smart-animate expand)
  - `101:1457` Org home · no projects yet
- **Code:** onboarding invite step (`skeleton 01-auth/onboarding-invite.md`); bulk invite API
- **Effort:** UI M · Backend S
- **Do:**
  - Chips with per-person role; "+N more" expands to the full list.
  - Invalid addresses show red; already-members show amber, with "N need attention · Review".
  - "Set all to".
  - **Backend:** bulk invite returns a per-address result. Today refusals for individual addresses are hidden.
- **Branch:** `feat/auth-t36-invite-team`
- **Commits:**
  1. `feat(orgs): bulk invite reports a result per address`
  2. `feat(ui): invite chips with roles and an expandable list`
  3. `feat(ui): flag invalid and existing members before sending`
- **PR:** `feat: invite your team step`
  > Invite many people with one role each, see who can't be invited and why before sending, and expand the full list smoothly. Figma 78:742, 108:1666, 98:1183.

## 37 · Docs

- **Code:**
  - `docs/architecture/auth-flow.md`
  - `design-foundations/skeleton/01-auth/*`
  - `design-foundations/skeleton/05-account/security.md`
  - `apps/docs` (security / 2FA page)
- **Effort:** UI S · Backend —
- **Branch:** `docs/auth-t37-flow`
- **Commits:**
  1. `docs: auth flow matches the shipped screens`
  2. `docs: two-factor and recovery guide`
- **PR:** `docs: auth, onboarding and two-factor`
  > Brings the flow doc, the page skeletons and the user docs in line with what shipped, linking each step to its Figma screen.
