# Authentication and onboarding flow

How a person gets from "I have a link or an email" to "I'm inside my organization", and what
every screen on the way does. The UI lives in `apps/ui/src/app/(auth)`,
`apps/ui/src/components/onboarding` and, for settings, `apps/ui/src/components/account` and
`apps/ui/src/components/security`; identity is `internal/controlplane/identity` (API details in
[`identity.md`](identity.md)).

**Design source:** Figma file `3l2Rg6sLHuIB8eOZ0Jw9Lj`, page **6.1 Auth flow**. Every step below
links to its frame; open any id `a:b` as
`https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=a-b`. Where the shipped behaviour and
a frame disagree, this document describes the code.

## Principles (from research)

Sources: Google's passkey UX write-up and help pages, the FIDO Alliance passkey UX guidelines,
and Google's 2024 sign-in redesign.

1. **Identifier first, never a menu.** The first screen asks for one thing, the work email, with
   one primary button, Continue. APILens decides the way in (SSO, this device's passkey, else an
   emailed code). Below "or" sit only **Sign in with a passkey** (when the browser has WebAuthn)
   and **Continue with Google** (when the deployment configures Google).
2. **The easiest way wins; the rest hides behind "Try another way".** Like Google, every step
   has a primary action and one quiet link that opens a short list of alternatives on demand.
3. **A passkey is one visible press away, never behind the code page.** "Sign in with a passkey"
   lists every account's passkey on the device (or a phone or security key), and the email
   field's autofill offers them too (WebAuthn conditional mediation). An account whose passkey
   is stored on this device (it last signed in here with it) gets its prompt from Continue;
   on Chrome 149+ Continue asks the browser whether any passkey is stored on this device
   (Immediate UI mode: its dialog shows only when one is). Everyone else, including a passkey
   kept on a phone or a security key, gets the code. **No code is ever sent while,
   or because, a passkey prompt was open**; Continue never reveals whether an address has
   passkeys (passkey-first comes from device memory only).
4. **A remembered person sees an account chooser**: up to three accounts, each row a button,
   plus "Use another account". Nothing else to decide.
5. **One axis, one surface, the product's own controls.** A top bar on the page gutters (logo
   left; Terms, Privacy, Support, Contact right), then a single 384px column on the page
   background: no card, no second colour. Every element shares the column's left and right edge
   (heading, field, full-width primary button, code boxes that fill the width, lists); the quiet
   action is plain text on the same left edge. Labels are `.ob-l`, fields 40px `.ob-in`, the
   primary `.ah-btn--lg`, type the product's `--font-sans`. Spacing is one scale in `ob.css`
   (`--sx-gap-*`): heading →8→ lead →32→ first control; field →8→ helper →16→ next field; 32
   before the primary button; button →16→ quiet action. The column sits at a fixed height, so
   an error never moves the heading.
5b. **Alive, not decorated.** The page is a shade deeper than the app's `--bg`. Behind the
   column (`aura.tsx`): the brand's 24px dot grid fading out from the middle, a spotlight that
   lights the grid near the pointer, and a slow accent glow that brightens while the form has
   focus and quickens while a request runs. All tokens, inert, and still under reduced motion.
6. **Who you are stays on screen**: after the email step the address is a chip with "Change".
7. **Never a blank screen**: route changes show a skeleton (`(auth)/loading.tsx`); requests show
   a bar on the column's top edge and a busy button that keeps its label. Errors sit under the
   input and say what to do next. An autofill failure before anyone acted shows nothing.

### Shared pieces

All auth screens are built from the same primitives (Figma components board
[74:103](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=74-103)):

- `CodeBoxes` (`components/onboarding/code-boxes.tsx`): six boxes; paste strips non-digits and
  fills them; the sixth digit submits by itself; a wrong code shakes, clears and refocuses (still
  under reduced motion); a locked state dims them. Verify, the 2FA step, the setup wizard,
  regenerate and turn-off all use it.
- `useRetryAfter` (`lib/retry-after.ts`): a live countdown for any 429; the control comes back
  on at zero.
- `Notice` (info / warn / error, dismissible), `BusyButton` (spinner, label kept, no double
  submit) and `QuietAction` ("Lead + link" on one baseline) in `auth-primitives.tsx`.

## Sign-in methods

| Method | When it shows | Notes |
|---|---|---|
| Email code (6 digits) | Always | Default path. The email carries only the code, with where the request came from. 15 minutes, single use. |
| Passkey | Browser has WebAuthn | "Sign in with a passkey" below "or" (any account on the device); email-field autofill; passkey-first from Continue for an account this device last signed in to with one; "Use a passkey instead" on Verify; on the 2FA step. Counts as two factors. Refused for SSO-enforced domains. |
| Google | The deployment configures Google | "Continue with Google" below "or" on sign in and sign up. |
| SSO | The typed domain has an SSO connection | The column switches to the SSO layout. Enforced: the only way. Optional: "Email me a code instead". |
| Two-factor | Account has an authenticator app on | After the first factor (not after a passkey); "Try another way" offers backup code, passkey, recovery, start over. Skipped on a browser trusted in the last 30 days. |

## Sign in (`/sign-in`)

[78:557](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=78-557) ·
component `components/onboarding/sign-in.tsx`, layout rules `lib/sign-in-layout.ts`.

"Sign in to APILens", one **Work email** field, **Continue**, then "or", **Sign in with a
passkey** (key icon; hidden without WebAuthn) and **Continue with Google** (hidden when Google is
not configured,
[115:11635](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11635)), then "New to
APILens? Create an account". Sign in never asks for a name. The code is requested with
`intent: "signin"`: an address with no account still gets `200`, and its email offers sign-up
instead of a code, so the answer never says which addresses have accounts.

```
 /sign-in                               Continue decides, nobody picks
 ┌───────────────────────────────┐      ├─ domain has SSO ───────────────→ IdP → /auth/callback
 │ Sign in to APILens            │      ├─ its passkey is stored on this device → passkey prompt (K4)
 │ Work email [                ] │      │      └─ cancelled → "We haven't sent a code yet" (K5)
 │ (Continue)                    │      ├─ Chrome 149+: a passkey stored here? → browser dialog (K4b)
 │                               │      └─ everyone else ────────────────→ /verify (code)
 │ ── or ──                      │                                         │ 2FA on? → /auth/2fa
 │ [key] Sign in with a passkey  │ ─→ any account's passkey (K1, K2)       │ (trusted browser: skip)
 │ [G] Continue with Google      │      ├─ cancelled → notice, nothing sent (K3)
 │ New to APILens? Create one    │      ├─ another account than typed → "Sign in as …?" (K6)
 └───────────────────────────────┘      └─ SSO-enforced domain → Continue with SSO (K7)
                                         no name yet → /onboarding/name
                                         code sign-in, no passkey here → /passkey-offer (K10)
                                         no organization → /onboarding/welcome
                                         returning → `next`, else last organization
```

- **Sign in with a passkey** below "or" (78:557), hidden without WebAuthn (C7
  [115:6310](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6310)); the email
  field's autofill offers passkeys whenever the browser can (C1
  [115:5914](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-5914)). There is no
  in-field badge; people found it unclear.
- **Entry errors** (`lib/entry-email.ts`, `lib/email-start.ts`): empty or not an email, "Enter a
  work email like you@company.com." (A1
  [115:3456](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3456), A2
  [115:3523](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3523)); a domain
  typo, "Did you mean …?" beside a still-usable address (A3
  [115:3590](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3590)); sending (A4
  [115:3386](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3386)); 429 with a
  live countdown and Continue off until it ends (A5
  [115:3660](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3660)); offline (A6
  [115:3729](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3729)); server error
  (A7 [115:3796](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3796)). The
  address is never cleared.
- **SSO** (`components/onboarding/sso.tsx`, `lib/sso.ts`): a 350 ms domain lookup. A match
  switches the column to the SSO layout
  ([76:86](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=76-86)): "Acme signs in
  with single sign-on. Next takes you there.", **Continue with SSO**, no Google and no passkey
  button.
  Optional SSO keeps "Email me a code instead" (B2
  [115:4594](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4594)); enforced
  SSO offers nothing else (B1
  [115:4522](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4522)). If the lookup
  had not answered, identity's `403 sso_required` shows the same notice. A failed provider
  return is B3 [115:4673](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4673).
  `/sign-in-sso` ([76:242](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=76-242))
  covers empty, no connection, lookup failed and redirecting (B4–B7
  [115:4795](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4795),
  [115:4752](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4752),
  [115:4838](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4838),
  [115:4881](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4881)).
- **Passkeys, every flow** (section 1c, `lib/passkey-sign-in.ts`, `lib/auth/passkeys.ts`):
  - K1 [176:10681](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-10681): the button runs a discoverable request (no email), so the browser's
    sheet lists every APILens passkey on the device for every account; K2 [176:10769](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-10769) the
    sheet's phone (QR) or security key when there is none here.
  - K3 [176:10842](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-10842): closing the sheet from the button sends nothing. Info notice "No
    passkey was used. Enter your email to get a code, or try the passkey again."; the field
    keeps focus.
  - K4 [176:10906](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-10906): Continue (or a chooser row) for an account this device last signed in
    to with a passkey stored on this device opens that account's passkey (email hint). "Stored
    on this device" is WebAuthn's `authenticatorAttachment: "platform"` on that sign-in (or on
    the passkey saved from the K10 offer). A passkey used from a phone (QR) or a security key,
    an entry remembered before this was known, and any other address get the code: a passkey
    sheet with nothing on it to pick is worse than the code. Device memory decides, never the
    server, so Continue reveals nothing.
  - K4b (Chrome 149+, Immediate UI mode): for any other address, Continue calls
    `navigator.credentials.get({publicKey, uiMode: "immediate"})` with an empty
    `allowCredentials`. The browser shows its account dialog only when a passkey for APILens is
    stored on this device (any account: a different one than typed goes through K6); with none it
    refuses at once, nothing appears, and the code is sent. The browser reports a dismissed
    dialog, a private window and a missing click the same way, so each of those also sends the
    code: the one exception to "a closed passkey prompt never sends a code", accepted because the
    person asked to sign in with that address. Feature-detected with
    `PublicKeyCredential.getClientCapabilities().immediateGet`; other browsers keep K4 alone.
  - K5 [176:10982](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-10982): that prompt cancelled sends nothing either. "Passkey cancelled. We
    haven't sent a code yet."; the primary becomes **Email me a code** and the passkey button
    **Try the passkey again**. Refused (C5 [115:6189](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6189)) offers the same choice with why;
    a passkey the server no longer knows (C4 [115:6122](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6122)) is forgotten through the Signal
    API and the code is offered; offline or throttled keeps the passkey route (C6
    [115:6256](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6256)).
  - K6 [176:11050](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-11050): the typed address goes with the assertion (verify's `email`). Another
    account's passkey answers `409 passkey_account_mismatch`; the Route Handler parks
    identity's `pending_token` in an httpOnly cookie (path `/api/auth/passkeys/login`) and the
    page asks "Sign in as amit@…?": **Continue as …** (`POST /api/auth/passkeys/login/confirm`)
    or **Email neel@… a code instead**. Never a silent switch.
  - K7 [176:11101](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-11101): an account whose domain enforces SSO gets `403 sso_required` (with
    `start_url` and the account's `email`): the field shows the account, an error notice says
    "Acme requires single sign-on, so passkeys can't be used for …", and the primary is
    **Continue with SSO**.
- **Notices** from `?reason=` / `?error=` (`lib/sign-in-notice.ts`) sit above the form,
  dismissible, and are removed from the URL: signed out, session expired, account deleted or
  being deleted, Google cancelled or unverified, `sso_required`, `2fa_locked`, `2fa_expired` (D1
  [115:11270](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11270), D3–D5
  [115:11415](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11415),
  [115:11490](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11490),
  [115:11565](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11565), F1–F6 from
  [115:21146](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21146)). Google
  sign-in refuses an account in its deletion grace period with `account_deleting`. There is no
  "account suspended" notice (F7, decision D6).

### Account chooser

[76:134](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=76-134) ·
`lib/remembered-account.ts`. A device remembers up to three accounts, newest first (E1
[115:20864](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-20864)). "Good to see
you" lists them with "Last used …", then "Use another account". Clicking an account goes to the
passkey prompt if it last signed in with one (cancelled, the field opens with the address and the
K5 choice), else sends a code. "Remove an account from this
device" (E2 [115:20940](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-20940))
forgets it here only. A notice sits above the list (E3
[115:21019](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21019)), a problem or
429 countdown under it (E4
[115:21083](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21083)). Sign up never
shows the chooser, and an invitation hides the accounts it isn't for.

## Sign up (`/sign-up`)

[87:1008](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=87-1008) (G1
[115:21763](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21763), G2
[115:21691](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21691)). Same
component in sign-up mode: "Create your account", **First name** and **Last name** side by side,
**Work email**, **Create account**, "or" Google, "Already have an account? Sign in", and the
Terms/Privacy line. No passkey button (a passkey belongs to an existing account).

- First name is required ("Enter your first name.", G5
  [119:11312](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=119-11312)); each name is
  at most 100 characters after trimming (G6
  [119:11395](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=119-11395)),
  `lib/sign-up-names.ts`. Entry errors as on sign in (G3
  [115:21832](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21832), G4
  [115:21903](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-21903)).
- The names travel with the email code (`first_name`, `last_name` on
  `POST /api/v1/auth/email/start`, intent `signup`) and identity sets them only when the code
  creates the account, so a new account never sees the name step.
- **Address already has an account**: identity answers exactly as for a new address and emails the
  same code (#1278 L8, replacing decision D1's `409 account_exists`, which revealed that the
  address had an account). `/verify` then signs in to the existing account; the typed names are
  only applied to an account the code creates. The field's "You already have an account. Sign in
  instead" state (G7
  [119:11544](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=119-11544), G8
  [119:11478](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=119-11478)) stays in the
  UI for a server that still answers `account_exists`, but identity no longer does.

## Verify (`/verify`)

[78:614](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=78-614) (new account
[94:1102](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=94-1102)) ·
`components/onboarding/verify.tsx`, states in `lib/verify-view.ts`.

"Check your email", the address as a chip with **Change**, six code boxes, **Verify**, "Didn't
get a code? Resend" (30-second cooldown), "Try another way", and **Keep me signed in on this
device for 30 days** (checked by default; unchecked gives a 24-hour session and says so, V12
[115:2980](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-2980)). The choice is
sent with the code, and kept in a short-lived `apilens_remember` cookie so the magic link,
opened from the email in this browser, honours it too.

| State | What it says / does | Frame |
|---|---|---|
| Wrong code | Shake, clear, "Wrong code. N attempts left." (identity's count, survives a reload) | [87:1065](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=87-1065) |
| Checking | Busy Verify | [87:1140](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=87-1140) |
| Pasted | Fills all six and submits | V2 [113:2534](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2534) |
| Last attempt | "1 attempt left. One more wrong code locks this one." | V4 [113:2676](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2676) |
| Locked (5 wrong) | Boxes dimmed, primary becomes "Send a new code" | V5 [113:2737](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2737) |
| Expired (15 min) | Digits stay red, "Send a new code" | V6 [113:2794](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2794) |
| Older code after a resend (`code_used`) | Reads as wrong, "Use the code from the newest email." No attempt counted | V7 [113:2863](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2863) |
| Used elsewhere (its link) | "This code was already used, likely by the link in the same email." | V14 [115:3927](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3927) |
| New code sent / resend cooldown | "New code sent. Check your inbox."; a resend inside 30 s gets `429 resend_cooldown` and the countdown, never a false "sent" | V8 [115:2734](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-2734), V9 [115:2798](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-2798) |
| Offline / server / rate limited | Digits stay; Try again, or a countdown | V17–V19 [115:4944](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4944), [115:5016](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-5016), [115:5087](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-5087) |
| Tab left open past 15 min | Notice up front on `visibilitychange`, "Send a new code" | V20 [115:5160](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-5160) |
| Signed in in another tab | "You're signed in" (`storage` event on the remembered account) | V21 [115:5227](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-5227) |
| From an invitation | Notice "After this you'll join Acme."; Verify reads "Joining Acme" | V25 [115:6886](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6886), V26 [115:6962](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6962) |

- **Still nothing? Get help** appears after one resend and opens "Didn't get the email?" (V10
  [115:2859](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-2859)): spam folder,
  typo, then send a new code, use a different email, use a passkey.
- **Try another way** ([94:1042](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=94-1042)):
  send a new code, use a passkey (only where the browser supports one), use a different email.
- **Use a passkey instead** (K8 [176:11175](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-11175)): a secondary button under Verify whenever the
  browser has WebAuthn, for an account whose passkey is on this or another device; Try another
  way's passkey row runs the same action. Cancelled (K9 [176:11264](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-11264)), "No passkey was used.
  The code we emailed still works." Another account's passkey asks first (K6).
- **Offer a passkey** (K10–K13 [176:11337](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-11337)–[176:11440](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=176-11440), `lib/passkey-offer.ts`,
  `/passkey-offer`): after a code sign-in of an account that has a name, when the browser has
  WebAuthn and this device does not already sign it in with a passkey, "Sign in faster next
  time" with **Add a passkey** (the Security settings ceremony) or **Not now**. Shown or skipped,
  it stays away for 30 days on this device (localStorage, per account). Saved (K12): the device
  remembers the account as a passkey one. Cancelled, already there or refused (K13): carry on.
  A session an organization restricts to setting up two-factor goes to that setup instead.
- **Change** and Back open sign in (or sign up) with the address filled in and `next` kept
  (`lib/entry-links.ts`, `lib/entry-draft.ts`).
- **After a correct code** (routing
  [115:11040](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11040)): signed in
  (V3 [113:2606](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2606)) goes to
  `next`; an account without a name goes to `/onboarding/name` first (Google and SSO accounts
  bring one); an account with an authenticator goes to the 2FA step (V22
  [115:6674](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6674)); a new
  account to Welcome (V23
  [115:6746](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-6746)).

### Magic link

`/verify?token=` (`lib/magic-link.ts`, `components/onboarding/link-landing.tsx`) is exchanged on
the server by `GET /api/auth/email/verify-link`, never in the browser.

- Opening: "Signing you in" (V13
  [115:3889](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3889)).
- Expired, used or superseded: "Link expired" with "Send a new link", the address prefilled
  ([76:468](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=76-468)).
- Could not be checked (`?link=error`): "We couldn't sign you in" with "Send a new link" and
  "Enter the code instead" (V15
  [115:3996](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3996)).
- Signed in as someone else: "You're already signed in" with continue as the current account
  (the link stays unused) or switch
  ([76:512](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=76-512)); switching shows
  "Switching account" (V16
  [115:4048](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4048)). The same
  address skips the exchange.
- A `next` that is an invitation is accepted on the way in, exactly as after a code.

## Two-factor step (`/auth/2fa`)

[77:305](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=77-305) ·
`components/onboarding/two-factor.tsx`, `lib/two-factor.ts`.

A first factor (code, link, Google, SSO) for an account with an authenticator answers
`2fa_required`; the pre-auth token sits in an httpOnly cookie scoped to `/api/auth/2fa` for 5
minutes and 5 attempts. The page shows "2-step verification", six boxes for the app's code,
**Verify**, "Try another way" and, when allowed, **Trust this browser for 30 days**.

- **On load** the page calls `GET /api/auth/2fa/status` (a Route Handler that reads the cookie
  and asks identity `POST /api/v1/auth/2fa/pending`, which counts no attempt). It answers
  `active` (attempts left, seconds left, `trust_allowed`, any open recovery), `expired`, or
  `signed_in` for a trusted browser (below). Expired, on load or while the page sits open, shows
  "This sign-in timed out" with **Sign in again** (T10
  [113:3220](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3220), T11
  [113:3271](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3271)).
- **Wrong code** (T2–T4
  [113:2121](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2121),
  [113:2178](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2178),
  [113:2235](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2235)): shake and
  attempts left; before the last one a warning "One more wrong code and you'll need to sign in
  again" with "Use a backup code instead". Two wrong app codes in a row add the phone-clock hint
  (T5 [113:2936](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-2936)).
- **Reused code** (`code_used`): an app code signs in once (identity keeps the last accepted
  30-second step); a replay says "That code was just used. Wait for the next one" and counts as
  an attempt (T6 [113:3000](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3000)).
- Offline and server errors keep the code (T7
  [113:3057](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3057), T8
  [113:3113](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3113)). The fifth
  refusal ends the pending sign-in: back to `/sign-in?reason=2fa_locked` (T9
  [113:3169](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3169)).
- **Recovery pending** (R5
  [115:4095](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4095)): when the
  account already has a recovery open, a notice says when two-factor turns off, or that it is
  ready to finish from the email.

### Try another way

[114:2083](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=114-2083). "Choose how to
sign in":

- **Use a backup code** (or back to the app): a `xxxx-xxxx` field (W2
  [114:2188](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=114-2188), W3
  [114:2235](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=114-2235)). A spent one
  answers `backup_code_used` (W4
  [114:2278](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=114-2278)). After signing
  in with one, identity returns `backup_codes_remaining`; with 3 or fewer left, or none, a
  reminder shows once before landing, with "Make new backup codes" (W5
  [114:2322](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=114-2322), W6
  [114:2353](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=114-2353)).
- **Use a passkey** (only where the browser supports one): a full passkey sign-in through
  `/api/auth/2fa/passkey`, which also clears the pending step (P1
  [115:3073](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3073)). Cancelled or
  offline offers Try again (P2
  [115:3109](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3109)); not this
  account's, or failed, offers a code instead (P3
  [115:3150](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3150)).
- **I lost access to everything**: account recovery (below).
- **Start over**: back to sign in.

### Trust this browser

T12 [113:3301](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=113-3301), decision
D4. Ticked with a correct code (or backup code), the exchange also returns a trusted-browser
token, kept in the httpOnly `apilens_trusted` cookie (scoped to `/api/auth/2fa`, 30 days;
identity stores only its hash). The next time a sign-in answers `2fa_required` in this browser,
the status call sends it to `POST /api/v1/auth/2fa/trusted` and signs in without the step. Turning
two-factor off, replacing the authenticator, account recovery and "sign out everywhere"
(`POST /api/v1/auth/logout-all`) end every trust; a refused trust loses its cookie and the form
shows. The UI has no "sign out everywhere" button: Settings → Sessions signs out one session or
all others (`revoke-others`), and neither ends trusted browsers. It is neither offered nor honoured for a member of an organization
that requires two-factor (`TwoFactor.TrustAllowed`): those members are asked every time.

## Account recovery (`/auth/recovery`)

`components/onboarding/recovery.tsx`, `lib/recovery-client.ts`, routing
[115:11711](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11711).

1. **Request** ([115:3196](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3196)):
   "Lost your device?", work email, **Send instructions**. Sending, repeat and rate-limit states
   R2–R4 ([115:3240](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3240),
   [115:3286](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3286),
   [115:3338](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-3338)).
2. **Check your inbox** ([77:453](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=77-453)):
   "If an account exists for …, we emailed instructions." Two-factor stays on for 24 hours. Asking
   again replaces the earlier request and restarts the wait.
3. **Pending** ([77:497](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=77-497)) at
   `/auth/recovery/status?token=`: "Recovery is pending" until the stated time; the 2FA step shows
   the same (R5).
4. **Ready** (R6 [115:4145](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4145)):
   a `recovery.ready` job emails `recovery_ready` at `ready_at` (unless the request was cancelled,
   replaced or finished first). "Recovery is ready", **Disable two-factor and sign in**;
   finishing (R7 [115:4190](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4190),
   R8 [115:4237](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4237)) deletes the
   authenticator and backup codes, ends every session and trusted browser, and signs this browser
   in.
5. **Done** (R9 [115:4272](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4272)):
   identity's `landing: "two_factor_setup"` lands on `/auth/recovery/done`, "Two-factor is off",
   with **Set up authenticator** (Security settings) or Later. When an organization requires two-factor, the session is
   restricted instead and goes to the required setup with the recovery wording (R10
   [115:4303](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4303)).

- **Cancel** ([77:542](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=77-542)) from
  the link in either email: "Cancel recovery and keep two-factor on".
- **Dead and cancelled links**: already completed, cancelled or replaced, unknown (R11
  [115:4343](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4343), R12
  [115:4377](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4377), R13
  [115:4412](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4412)).
- **SSO-managed** (R14
  [115:4442](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4442)): an address
  whose organization enforces SSO gets `sso_required` instead; "Ask your Acme admin".

## Security settings (`/settings/security`)

`components/account/two-factor-settings.tsx`, `authenticator-setup.tsx`,
`two-factor-dialog.tsx`, `components/security/passkeys.tsx`.

**Two-factor card** (off
[115:7062](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-7062), on
[115:7361](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-7361)): an
**Authenticator app** row ("Not set up" / "On") with Set up, or Replace and Turn off; once on, a
**Backup codes** row "N of 10 left" with Regenerate, a warning at 3 or fewer (low
[115:7692](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-7692), none
[115:8034](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-8034)).

**Confirm it's you.** Set up and Replace need a sign-in less than 10 minutes old. An older one
opens the shared re-auth dialog first (`components/reauth-dialog.tsx`: passkey, then a code from
the app, then an emailed code) and continues after; it never signs the user out (choose
[115:8703](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-8703), passkey
[115:9030](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-9030), email code
[115:9360](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-9360), wrong
[115:9689](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-9689), rate limited
[115:10018](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-10018), couldn't load
[115:10349](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-10349), couldn't start
[115:22201](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-22201), too many
attempts [115:23534](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-23534)).
Turn off and Regenerate are confirmed by a code instead. Verify, replace, turn off and regenerate
share one per-user rate limit.

**Setup wizard**, three steps in one dialog: preparing
([115:17415](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-17415)), **1. Scan
the QR code** with the key to copy for manual entry
([115:17730](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-17730)), **2. Enter
the code from your app**
([115:18369](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-18369); wrong
[115:18712](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-18712), expired or
clock [115:19059](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-19059),
checking [115:19413](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-19413)),
**3. Save your backup codes**: ten codes shown once, Copy codes / Download .txt / Print, and
"I saved my backup codes somewhere safe" must be ticked before Done; the dialog can't be
dismissed until then ([115:19759](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-19759),
saved [115:20142](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-20142), on
[115:20525](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-20525)). Other
states: started again (a new key;
[115:22530](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-22530)), restarted in
another tab (`pending_replaced`,
[115:22871](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-22871)), already on
([115:23216](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-23216)), server error
([115:23881](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-23881)), couldn't copy
([115:24232](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-24232)).

**Backup codes: regenerate only** (decision D3; codes are stored hashed, so there is no "View",
and [115:24618](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-24618) is not
built). "Make new backup codes" warns that the current ones stop working, asks for a code from
the app ([115:25025](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-25025), wrong
[115:25406](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-25406)) or, from "Use a
backup code" (not in the design), one of the current backup codes, then shows the
ten new codes in the same locked save step
([115:25791](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-25791), saved
[115:26206](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-26206)).

**Replace authenticator** (new phone, 2FA stays on). Replace goes through confirm-it's-you, then
"Scan with your new app" and "Enter the code from your new app"
([115:27023](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-27023),
[115:27396](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-27396)). Identity
keeps the new secret pending beside the old one, which signs in until the new code is confirmed;
then the old app stops working at once, trusted browsers are forgotten, and backup codes are
kept: "Authenticator replaced. Codes
from your old app no longer work."
([115:27771](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-27771)). Audited
`totp.replaced`, with a security email. There is no separate confirm dialog before the QR code
(the frame [115:26657](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-26657));
the re-auth dialog plays that part when the sign-in is older than 10 minutes.

**Turn off** ([115:28107](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-28107)):
warns that sign-in will need only the email or passkey and that the backup codes stop working,
then takes a code from the app or, via "Use a backup code", a backup code
([115:28492](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-28492), wrong
[115:28867](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-28867)). Done:
"Two-factor authentication is off. Your other devices stay signed in."
([115:29601](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-29601)). Trusted
browsers end with it.

**Passkeys card**: empty
([116:9697](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-9697)), the browser
prompt ([116:9943](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-9943)), name it
after adding ([116:10295](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-10295)),
already on this device
([116:10996](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-10996)), rename
([116:11338](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-11338)), remove
([116:11689](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-11689), removed
[116:12033](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-12033)), unsupported
browser ([116:12629](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-12629)),
network error ([116:12971](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-12971)).
The table shows each passkey's authenticator, a Synced badge, when it was added and last used.

## Organizations that require two-factor

Owners and admins set `require_two_factor` with `PATCH /api/v1/orgs/{slug}` (audited
`org.updated`). **There is no toggle in organization settings yet**; the API is the only way to
turn it on. A second factor is a confirmed authenticator app or a passkey.

- **Restricted session.** Every access token identity issues asks the policy; a member of a
  requiring organization with no second factor gets `setup_2fa: true`, and
  `identity.TwoFactorSetupGate` answers `403 two_factor_required` to everything outside
  `/api/v1/auth` and `/api/v1/users/me`. `GET /users/me/context` reports
  `two_factor_setup_required`, and `getContext` (`lib/auth/server.ts`) sends any page to
  `/two-factor-required?next=…`.
- **Required setup** (`components/onboarding/required-two-factor.tsx`), full screen with Sign out
  as the only other way out: "Acme requires two-step verification" with "Required by Acme" (and
  "Other organizations you belong to are not affected." when there are others; O1
  [115:4481](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-4481)), then **Set up
  authenticator** (through confirm-it's-you when needed): scan, code, save backup codes, one step
  per screen ([117:10919](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=117-10919),
  [117:10968](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=117-10968),
  [117:11018](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=117-11018),
  [117:11080](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=117-11080)). Finishing
  refreshes the session (the new token is unrestricted) and continues to `next` ("Continue to
  Acme"). After a recovery the wording changes (R10). The screen offers only the authenticator
  app, although a passkey would also satisfy the policy.
- **Settings** show "Required by Acme" on the two-factor card
  ([115:8368](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-8368)). With no
  passkey, Turn off is blocked: "You can't turn this off", with Replace offered instead
  ([115:29242](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-29242)). Without the
  app, the only passkey can't be removed
  ([116:12349](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=116-12349)). Identity
  refuses both with `403 two_factor_required` under a per-user lock.
- Trust this browser is not offered to these members.

## Invitation (`/invite/{token}`)

`components/onboarding/invite.tsx`, `lib/invitations.ts`, all sixteen states I1–I16 from
[104:1212](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1212) to
[104:1863](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1863), routing
[105:1640](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=105-1640).

- **Pending**: "Join Acme on APILens", "Ada invited you to join Acme as a Member" (plus any
  project roles), the masked invited address and when it expires.
  - Signed out, the invitee signs in right here and never types an address
    ([657:18628](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=657-18628)). The
    lookup's `sign_in` says what it takes (`identity.InvitedSignIn`):

    | `sign_in` | When | What the page asks for |
    |---|---|---|
    | `join` | No account, link emailed in the last 15 minutes | A name; no code |
    | `code` | No account, older link | A name, then a code sent to the invited address |
    | `existing` | The address has an account | A code, always |
    | `restore` | The account is scheduled for deletion | A code, which also restores it |
    | `sso` | The domain enforces single sign-on | Continue with SSO, nothing else |

    A resend makes the link fresh again. **Try another way** opens `/sign-in` or `/sign-up` with
    `?next=/invite/{token}`. Every way in (this page, code, magic link, passkey, second factor,
    recovery) accepts the invitation on the way through (`signedIn` in `lib/auth-routes.ts`), so
    the page isn't shown again; Verify says which organization it joins (V25, V26).
  - Signed in as the invited address: one click.
  - Signed in as someone else (lookup `viewer: other`, I5): "This invitation is for a different
    address", **Sign in with a•••@acme.dev** (signs out, keeps `next`) or "Stay signed in as …".
  - Signed in but the address isn't verified (`invite_email_unverified`, I6
    [104:1477](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1477)): "Confirm …",
    a code is sent and entered here, then it accepts.
  - An account without a name gives it on `/onboarding/name` first.
- **Accepted, with something to say**: "You're already in Acme" with the role unchanged (I7
  [104:1526](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1526)), or "You're in
  Acme" with the projects that were full (`skipped_projects`, project member limit) listed as not
  added (I16).
- **Can't be used** (lookup reasons, I8–I13
  [104:1568](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1568),
  [104:1663](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1663),
  [104:1706](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1706),
  [104:1735](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1735),
  [104:1770](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=104-1770)):
  - `invite_accepted`: "You're in Acme" when the session's user accepted it and is still a member
    (Back after joining), else "This invitation was already used".
  - `invite_revoked`: "This invitation was withdrawn".
  - `invite_replaced`: "There's a newer invitation" (a resend rotated the link, or the address was
    invited again).
  - `org_deleted`: "Acme no longer exists".
  - `invite_expired`: "This invitation expired" (valid for 7 days).
  - `invite_malformed`: "This link is incomplete"; unknown token: "Invitation not found".
  - Rate limited: "Too many tries" with a countdown; server error: "We couldn't open this
    invitation".
- An invitation also appears on Welcome when the person signed up without the link.

## Welcome and the organization step (`/onboarding/welcome`)

`components/onboarding/welcome.tsx`, `lib/welcome.ts`, `lib/org-step.ts`. Signed in, so the
app's own top bar (`SetupBar`) sits above. An account without a name is sent to
`/onboarding/name` ("What should we call you?",
[78:685](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=78-685)) first. One job per
case:

- **Invited** ([77:758](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=77-758)):
  "Join Acme", or "Join your team" for several invitations (W3
  [105:1544](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=105-1544)), or "Choose
  where to start" for invitations mixed with organizations already joined (W2
  [105:1498](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=105-1498)); "Create a new
  organization instead" is the quiet action. An invitation that disappeared while the page was
  open reloads the list, and with nothing left the page falls back to creating one (W1
  [105:1447](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=105-1447)); a refused
  join says why (W4
  [105:1590](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=105-1590)).
  Joining lands on the project the invitation named, else the organization.
- **Already a member of one, nothing pending**: "Welcome to Acme", continue into it.
- **Neither: Name your organization** (O1–O21,
  [100:1141](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=100-1141) …
  [100:2325](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=100-2325)). The name is
  suggested from the person's name (up to 100 characters, a counter near the limit). The address
  follows the name until edited (`host/org/slug · Available · Edit`), is cleaned as typed ("You
  typed …, saved as …"), at most 63 characters, and can be reset to follow again. Availability
  (`GET /api/orgs/slug-available`): taken, with up to three suggestion badges that fill the
  field in one click (O5 [100:1340](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=100-1340));
  taken by colleagues on the same company domain, with a callout (O7
  [100:1499](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=100-1499)); the user's own
  recently deleted organization, with "Restore Acme instead?" (O8
  [100:1578](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=100-1578), audited
  `org.restored`); reserved words (O13
  [100:1879](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=100-1879)); suggestions for
  non-Latin names; "Couldn't check now. We'll confirm when you create." when the lookup fails;
  "Someone just took that address" on a race.

There is no joining by email domain: an invitation is the only way into an organization the
person doesn't belong to.

## Invite your team (`/onboarding/invite?org=&next=`)

`components/onboarding/invite-team.tsx`, `lib/invite-team.ts`. Only right after **creating** an
organization (joining skips it), and only for its owners and admins; anyone else goes straight
to `next`, the organization's home, where the first project is created (org home with no
projects [101:1457](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=101-1457)).

- One field of email chips, each with its own role (Member by default); the compact view shows
  four and "+N more" ([78:742](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=78-742)),
  which expands to the full list with one row per person and **Set all to**
  ([98:1183](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=98-1183)).
- Before sending, an address that isn't valid is red ("Not a valid email") and one already in
  the organization is amber ("Already in Acme"); the summary reads "12 people · 10 ready" with
  "2 need attention · Review"
  ([108:1666](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=108-1666)). Flagged
  chips are never sent; at most 50 at a time.
- **Send N invitations** posts to the organization's invitations; the API answers one result per
  address (`invited`, `replaced`, `already_member`, `duplicate`, `invalid_email`), and the
  refused ones stay as flagged chips. **Skip for now** goes on.

## Routing and redirects

The proxy (`src/proxy.ts`) decrypts the session cookie on every request and asks
`lib/auth-gate.ts` what to do. Pages add their own checks on top. Entry routing table
[115:26539](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-26539), Verify
[115:11040](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11040), recovery
[115:11711](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=115-11711), invitation
[105:1640](https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=105-1640); unit tests cover
the entry and Verify rows.

| Page | Signed out | Signed in |
|---|---|---|
| `/sign-in`, `/sign-up` | Shown; `?email=` fills the field | Bounce to `next`, else `/` |
| `/verify` (code entry) | Shown; no `email` → `/sign-in` (keeps `next`) | Bounce to `next`, else `/`. A refresh or Back after a correct code lands in the app |
| `/verify?token=` / `?link=` (magic link) | Exchanged on the server, then `next` | Same address: continue. Another: "Continue as … / Switch" |
| `/auth/2fa` | Shown; checks `GET /api/auth/2fa/status` on load (the pre-auth cookie is scoped to `/api/auth/2fa`); expired → "This sign-in timed out" | Bounce to `next`, else `/` |
| `/auth/recovery` (request) | Shown | Bounce to `/` |
| `/auth/recovery/status`, `/cancel` | Shown (emailed links) | Shown: the real owner cancels from here |
| `/auth/recovery/done` | No session: on to sign in | "Two-factor is off", set it up again |
| `/invite/{token}` | Shown; signs in and joins on the page itself | Shown; Accept joins, wrong address → sign in as the invited one |
| `/onboarding/*` | → `/sign-up`, keeping a step's own `next` | Name first if missing; Welcome until the user has an organization |
| `/two-factor-required` | → `/sign-in?next=…` | Shown while the session is restricted, else straight to `next` |
| `/` | → `/sign-in` | Last project, or Welcome |
| Anything else | → `/sign-in?next=<page>` | Shown; a restricted session → `/two-factor-required?next=<page>` |

Leaving the flow (signed in, second factor passed, organization joined or created, invitation
accepted, recovery confirmed) is a full page load that replaces the history entry
(`lib/leave-flow.ts`), never a client navigation, so no finished step stays in the router cache.
An auth page restored from the browser's back-forward cache reloads (`onboarding/fresh.tsx`),
so the gate decides again.

## States every screen handles

| State | Treatment |
|---|---|
| Route loading | `(auth)/loading.tsx`: logo, title bar, two field bars (skeleton pulse, still with reduced motion). |
| Request in flight | Indeterminate bar on the column's top edge + busy button with `aria-busy`, label kept. |
| Success hand-off | Button keeps loading until the next page replaces this one (no flash of the old form). |
| Invalid input | Inline under the field, `aria-invalid` + `aria-describedby`. |
| Wrong code | Boxes shake (still with reduced motion), clear, refocus; attempts left from identity. |
| Rate limited | `useRetryAfter` countdown in the message; the control is off until it ends. |
| Offline / identity down | "We couldn't reach APILens" inline with Try again; nothing lost from the form. |
| Notices from redirects | `?error=`/`?reason=` banner above the form, dismissible, removed from the URL. |

## What was removed in the revamp

- The right-hand brand panel on every screen (eyebrow, three-line headline, story, fake receipt).
- The stack of method buttons on the first screen (passkey, generic SSO) and the
  `GET /auth/providers` loader that fed them (`sign-in-providers.ts`, `sign-in-methods.ts`). Google
  came back as the single provider below "or", shown only when configured.
- The step track, status badges over headings, the "Last time you signed in as…" line, the
  Docs/Help top bar and the generic info notes under forms.
- The name kept in browser storage between sign-up and Verify (`pending-name.ts`): names now
  travel with the email code.
- Joining an organization by verified email domain.
- "View backup codes" (decision D3).

## Email touchpoints

Every email these flows send, as designed in Figma page 6.2 Emails. Templates and the full send
matrix are in `internal/platform/email/templates/README.md`.

| Step | Email | Notes |
|---|---|---|
| Entry → Verify | `auth_code` (E1), or `auth_no_account` (E2) for an unknown address | Code only; the details name the requesting browser and time. |
| Sign-in from a new device or network | `new_signin` (E5) | Says how they signed in (passkey, email code, Google, SSO). |
| Re-authentication before a sensitive change | `reauth_code` (E3) | No sign-in link, on purpose. |
| Email change | `email_change` (E4) to the new address, then `security_change`/`email_changed` (E11) to the old one | |
| Passkeys, two-step, backup codes | `security_change` (E6–E13) | Names the passkey; can't be turned off. |
| Lost device recovery | `recovery_requested` (E14) at once, `recovery_ready` (E15) when the wait ends | The ready email is a scheduled job that checks the request is still pending. |
| Invitation | `invitation` (E16, E17) | Lists every project the invitation gives a role on. |
| Invitation accepted | `invitation_accepted` (E18) to the inviter | Not when the person was already a member; off with `team_emails`. |
| Org turns on its two-step rule | `org_two_factor_required` (E19) | To members without a second factor, at most once a day per org. |
| First organization created | `welcome` (E27) | Once per user (`users.welcome_sent_at`). |
| Account deleted | `account_deletion_scheduled` (E28) | Always sent; "Restore my account" goes to sign-in with the address. |

## Follow-ups (not built yet)

- A toggle for "Require two-factor" in organization settings (the API exists).
- An "account suspended" notice (decision D6), once an admin suspend feature exists.
- Showing the org's logo (not only its initial) on the invitation and Welcome cards.
