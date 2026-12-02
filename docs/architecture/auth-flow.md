# Authentication and onboarding flow

How a person gets from "I have a link or an email" to "I'm inside my organization", and what
every screen on the way does. The UI lives in `apps/ui/src/app/(auth)` and
`apps/ui/src/components/onboarding`; identity is `internal/identity`.

## Principles (from research)

Sources: Google's passkey UX write-up and help pages, the FIDO Alliance passkey UX guidelines,
and Google's 2024 sign-in redesign.

1. **Identifier first, never a menu.** The first screen asks for one thing, the email, with one
   button, Next. APILens decides the way in (SSO, this device's passkey, else an emailed code). No
   "or", no stack of method buttons. Google does exactly this and FIDO recommends it.
2. **The easiest way wins; the rest hides behind "Try another way".** Like Google, every step
   has a primary action and one quiet link that opens a short list of alternatives on demand.
3. **Passkeys live in the email field's autofill**, not in a button. A device that last used a
   passkey goes straight to the passkey prompt; cancelling it drops straight to the emailed code.
4. **A remembered person sees an account chooser**: the account row is the button, plus "Use
   another account". Nothing else to decide.
5. **One axis, one surface, the product's own controls.** A top bar on the page gutters (logo
   left; Terms, Privacy, Support, Contact right), then a single 384px column on the page
   background: no card, no second colour. Every element shares the column's left and right edge
   (heading, field, full-width primary button, code boxes that fill the width, lists); the quiet
   action is plain text on the same left edge. Labels are `.ob-l`, fields 40px `.ob-in`, the
   primary `.ah-btn--lg`, type the product's `--font-sans`, spacing on 8px (8 within a group, 16
   between controls, 32 between groups). The column sits at a fixed height, so an error never
   moves the heading.
5b. **Alive, not decorated.** The page is a shade deeper than the app's `--bg`. Behind the
   column (`aura.tsx`): the brand's 24px dot grid fading out from the middle, a spotlight that
   lights the grid near the pointer, and a slow accent glow that brightens while the form has
   focus and quickens while a request runs. All tokens, inert, and still under reduced motion.
6. **Who you are stays on screen**: after the email step the address is a chip with "Change".
7. **Never a blank screen**: route changes show a card skeleton (`(auth)/loading.tsx`); requests
   show a bar on the card's top edge and a busy button. Errors sit under the input and say what
   to do next. An autofill failure before anyone acted shows nothing.

## Sign-in methods

| Method | When it shows | Notes |
|---|---|---|
| Email code (6 digits) | Always | Default path. Code also arrives as a magic link. |
| Passkey | Browser has WebAuthn | Email-field autofill; passkey-first when this device last used one; "Try another way" on Verify. |
| SSO | The typed domain has an SSO connection | Next goes to it. Enforced: the only way. Optional: "Email me a code instead". |
| Two-factor | Account has TOTP on | After Verify; "Try another way" offers backup code, lost device, start over. |

Google and GitHub are intentionally absent (see `lib/sign-in-methods.ts`).

## The unified entry (`/sign-in`, `/sign-up`)

Both routes render the same `SignIn` component; only the heading differs ("Sign in to APILens" or
"Create your APILens account"). The email code is always requested with `intent: "signup"`:
identity signs an existing account in and creates a new one only when its code is verified
(`FindOrCreateVerified`), so the answer is identical for both and reveals nothing. This removes
the old dead end where a new person on `/sign-in` received a "you have no account" email.

```
 /sign-in, /sign-up                     Next decides, nobody picks
 ┌──────────────────────────────┐       ├─ domain has SSO ──────────→ IdP → /auth/callback
 │ Sign in      [ email       ] │       ├─ device's last was passkey → passkey prompt
 │ to continue                  │       │      └─ cancelled ─────────→ emailed code
 │      Create account  (Next)  │       └─ everyone else ───────────→ /verify (code)
 └──────────────────────────────┘                                     │ 2FA on? → /auth/2fa
                                         new user → /onboarding/welcome → org
                                         returning → `next` or last org
```

## Journeys

### New person, no invitation
1. **Create account** (`/sign-up`): first name, last name, work email, "Continue with email". The
   name is kept in this browser (`lib/pending-name.ts`) because the account only exists once its
   code is verified.
2. **Verify**: six boxes, paste fills all and submits itself. Account chip with "Change". On
   success the name is saved, only if the account has none (`verify/actions.ts`), so an existing
   account that used this form keeps its own. "Try another way": new code, passkey, other email.
3. **Name, always.** Every account has a first and last name before anything else, whichever way
   it came in. Typed on create account, it is saved silently after the code. Otherwise (a new
   address entered on `/sign-in`, an emailed link, an invitation) the code page, Welcome and the
   invitation page send the account to `/onboarding/name?next=` ("What should we call you?",
   prefilled from this browser when it kept one), which passes straight on once a name exists.
4. **Organization** (`/onboarding/welcome`, already signed in), one job per case:
   - invited: the invitations, "Join Acme", with "Create a new organization instead" as the
     quiet action;
   - the verified email domain matches organizations: "Join" them, or "Create a new organization
     instead";
   - neither: "Name your organization", prefilled from the name; its address is one line under it
     (`host/org/slug · Available · Edit`) and opens as a field only when edited or taken.
   The page never asks for the name. The user is signed in here, so it carries the app's own top
   bar (`SetupBar`: home / Set up, Docs, the account menu with account settings, appearance and
   sign out) instead of the public links. If the account has no name yet (the emailed link was
   opened in another tab), the name this browser kept (`localStorage`) is saved quietly; account
   settings works without an organization too.
5. **Invite your team** (`/onboarding/invite?org=&next=`), only after creating an organization
   (joining one skips it): one chip field of work emails (each chip its own role, Member by
   default), "Send invitations" or "Skip for now". Shown only to an owner or admin of that
   organization; anyone else goes straight on.
6. Lands on the new project's setup guide, or the joined organization.

### Returning person
1. The device remembers the account: "Choose an account" with that account and "Use another
   account". Clicking the account goes straight to the passkey prompt if that is how they last
   signed in, else sends a code.
2. Verify (and 2FA if on), then `next` or their last organization.

### Invitation
- **Signed out**: `/invite/{token}` shows the org, inviter, role, project roles and the masked
  invited address, with "Accept invitation". Accept → the unified entry with
  `next=/invite/{token}` → Verify → back on the invitation, signed in → accept → the org.
- **Signed in as the invited address**: one click, "Accept invitation".
- **Signed in as someone else**: inline mismatch, "Sign in with a•••@acme.com" signs out and
  restarts the entry for the right address.
- **Expired, revoked, used or unknown**: a single explanatory card and "Back to sign in".
- An invitation also appears as the first card on Welcome when the person signed up without the
  link, so nothing is lost if they ignored the email.

### SSO
Typing an address on a domain with SSO shows "Acme signs in with single sign-on. Next takes you
there." Enforced, it is the only way; optional, the quiet action becomes "Email me a code
instead". If the lookup hadn't answered yet, the server's `sso_required` refusal shows a notice.

### Magic link
`/verify?token=` is exchanged on the server. A link for someone else while signed in offers
"Continue as current" or "Switch". An expired link offers a new one with the address prefilled.

### Lost second factor
2FA → "Lost your device?" → `/auth/recovery` (email confirmation, 24 h cooling-off, cancel link).

## Routing and redirects

The proxy (`src/proxy.ts`) decrypts the session cookie on every request and asks
`lib/auth-gate.ts` what to do. Pages add their own checks on top.

| Page | Signed out | Signed in |
|---|---|---|
| `/sign-in`, `/sign-up` | Shown | Bounce to `next`, else `/` |
| `/verify` (code entry) | Shown; no `email` → `/sign-in` (keeps `next`) | Bounce to `next`, else `/`. A refresh or Back after a correct code lands in the app |
| `/verify?token=` / `?link=` (magic link) | Exchanged on the server, then `next` | Same address: continue. Another: "Continue as … / Switch" |
| `/auth/2fa` | Shown; an expired or used pending sign-in → `/sign-in?reason=2fa_expired` on submit (its cookie is scoped to `/api/auth/2fa`, so the page cannot check it first) | Bounce to `next`, else `/` |
| `/auth/recovery` (request) | Shown | Bounce to `/` |
| `/auth/recovery/status`, `/cancel` | Shown (emailed links) | Shown: the real owner cancels from here |
| `/invite/{token}` | Shown; Accept → `/sign-up` (or `/sign-in` on a remembered device) `?next=/invite/{token}` | Shown; Accept joins, wrong address → sign in as the invited one |
| `/onboarding/welcome` | → `/sign-up?next=/onboarding/welcome` | Shown until the user has an organization, then its project |
| `/` | → `/sign-in` | Last project, or Welcome |
| Anything else | → `/sign-in?next=<page>` | Shown |

Leaving the flow (signed in, second factor passed, organization joined or created, invitation
accepted, recovery confirmed) is a full page load that replaces the history entry
(`lib/leave-flow.ts`), never a client navigation, so no finished step stays in the router cache.
An auth page restored from the browser's back-forward cache reloads (`onboarding/fresh.tsx`),
so the gate decides again.

## States every screen handles

| State | Treatment |
|---|---|
| Route loading | `(auth)/loading.tsx`: logo, card, title bar, two field bars (skeleton pulse, stills with reduced motion). |
| Request in flight | Indeterminate bar on the card's top edge + `is-loading` button with `aria-busy`. |
| Success hand-off | Button keeps loading until the next page replaces this one (no flash of the old form). |
| Invalid input | Inline under the field, `aria-invalid` + `aria-describedby`. |
| Wrong code | Boxes shake (still with reduced motion), clear, refocus; attempts left in the message. |
| Rate limited | Live countdown in the message; button disabled until it ends. |
| Offline / identity down | "Try again" inline, nothing lost from the form. |
| Notices from redirects | `?error=`/`?reason=` banner above the form, dismissible, removed from the URL. |

## What was removed in the revamp

- The right-hand brand panel on every screen (eyebrow, three-line headline, story, fake receipt).
- The "or" divider and every method button on the first screen (passkey, generic SSO); the
  `GET /auth/providers` loader that fed them (`sign-in-providers.ts`, `sign-in-methods.ts`).
- The separate sign-up component; `/sign-up` is the same entry with a different heading.
- The step track, status badges over headings, the "Last time you signed in as…" line, the
  Docs/Help top bar and the generic info notes under forms.
- "Resend", "Use another email" and "Use a passkey instead" links on Verify, and the backup-code
  / lost-device / back links on 2FA: all now live behind "Try another way".

## Follow-ups (not built yet)

- Remember-me per device (session length) as an explicit choice on Verify.
- Showing the org's logo (not only its initial) on the invitation and Welcome cards.
- A short "You're in" confirmation on the first landing after Welcome.
