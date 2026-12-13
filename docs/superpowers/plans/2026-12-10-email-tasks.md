# Email: implementation tasks (from the Figma design)

**Design source:** Figma file `3l2Rg6sLHuIB8eOZ0Jw9Lj`, page **6.2 Emails**.
Open a node as `https://www.figma.com/design/3l2Rg6sLHuIB8eOZ0Jw9Lj?node-id=<id with - instead of :>`.

- **When we send email** (trigger, recipient, opt-out, status for every email): `183:587`
- **Email components** (Button, Tag, Code, Detail row, Callout): `179:3`
- **Emails E1–E28:** ids in each task below. The dark-mode examples are in section **H · Dark mode**.

**Base branch:** `main-sandbox`. Code citations are against `origin/main-sandbox` @ `1538f8dd`.

**Format:** one task = one branch = one PR, done in order. Effort: **S** ≤ half a day, **M** 1–2 days, **L** 3+ days.

---

## Rules for every task

1. **Setup:** fresh worktree from `origin/main-sandbox` (`git worktree add ../apilens-mNN -b <branch> origin/main-sandbox`).
2. **Read the design first.** Use `get_screenshot` on the listed email frames. The copy in Figma is the source of truth. The caption above each frame says what triggers the email and its status.
3. **Where the templates live:** `internal/email/templates/<name>.txt.tmpl` (subject + plain text, always) and `<name>.html.tmpl`. Data keys are documented in `internal/email/catalog.go`; keep that file in sync.
4. **Template rules** (`templates/README.md`):
   - subjects in sentence case;
   - no exclamation marks;
   - `missingkey=error`;
   - jobs carry tokens, never URLs;
   - no tracking pixels.
5. **Golden files:** after any template change run `go test ./internal/email -update` and review the golden diff in `internal/email/testdata/golden`.
6. **Gates:** `go test ./internal/...`. When UI code is touched: `pnpm -C apps/ui exec tsc --noEmit`, `biome check`, `vitest run <touched>`. No browser e2e.
7. **Never send real email.** Use the local SMTP catcher (Mailpit on :8025 in the compose stack) and `@example.com` / `@acme.dev` addresses.
8. **Commits:** conventional commits; end each one with the attribution line your harness gives you.
9. **PR body:**
   - what changed;
   - a `## Emails` list of Figma links;
   - a `## Test plan` (gates run + golden diff reviewed);
   - screenshots of the rendered HTML (light and dark) next to the Figma frame;
   - end with the attribution line your harness gives you.

## D · Open decisions (defaults in bold)

| # | Decision | Default |
|---|---|---|
| ED1 | Logo in emails: today the wordmark is text only ("no images") | **Hosted PNG lockup** (`email.logo_url`, light + dark variants), `alt="APILens"`. Text wordmark when unset (self-hosted) |
| ED2 | Location in sign-in emails (E1, E5) | **Country + city from the existing IP lookup, marked "approximate"**; omitted when unknown |
| ED3 | Welcome email reply-to | **`support_email` config**; no reply-to when unset |
| ED4 | "Someone joined" email (E18) | **On by default**, controlled by a new `team_emails` preference |

---

## Order at a glance

| # | Task | Backend | UI | Emails |
|---|---|---|---|---|
| M01 | New email shell, partials and preview tool | M | — | all |
| M02 | Sign-in and account emails | S | — | E1–E5 |
| M03 | Security change emails + "authenticator replaced" | S | — | E6–E13 |
| M04 | Recovery emails + send "recovery ready" | M | — | E14–E15 |
| M05 | Invitation lists every project | S | — | E16–E17 |
| M06 | "Someone joined" + team emails preference | S | S | E18 |
| M07 | Org requires two-step email | S | — | E19 |
| M08 | Project emails | S | — | E20–E22 |
| M09 | Alert and incident emails + unsubscribe | M | S | E23–E26 |
| M10 | Welcome email | S | — | E27 |
| M11 | Account deletion email | S | — | E28 |
| M12 | Docs | S | — | — |

---

## M01 · New email shell, partials and preview tool

- **Design:**
  - components `179:3`;
  - any email, e.g. `180:13` E1 for the anatomy;
  - dark mode in section H.
- **Code:**
  - `internal/email/templates/layout.html.tmpl`, `layout.txt.tmpl`
  - `internal/email/render.go` (template funcs)
  - `catalog.go`
- **Effort:** Backend M
- **Do:**
  - **Layout:** grey page, 600 px white card with 12 px radius and a hairline border, 32 px padding.
    - Above the card: the eagle lockup (ED1).
    - Below the card, a footer with three lines:
      - `reason` ("You're getting this because …");
      - optional footer links;
      - "APILens · API observability for teams · apilens.ai".
  - **Colours:** take them from `apps/ui/src/styles/tokens.css` (accent, text, border, status), for light and `prefers-color-scheme: dark`. Keep the existing `color-scheme` meta tags.
  - **Preheader:** a hidden span from a `preheader` block that each template defines.
  - **Partials** (`{{define}}` blocks in the layout):
    - `button` (primary/secondary/danger);
    - `tag` (neutral/accent/success/warning/danger);
    - `code` (6-digit, spaced "482 913");
    - `details` (label/value rows);
    - `callout` (info/warn/danger);
    - `metric`;
    - `list`;
    - `steps`;
    - `strip` (4 px severity bar on the card top).
  - **Table layout:** use table-based layout and inline styles (Gmail strips `<style>` in some cases); keep the `<style>` only for dark mode.
  - **Config:** `email.logo_url`, `email.logo_dark_url`, `email.support_email` in `internal/platform/config`.
  - **Preview tool:** `go run ./cmd/emailpreview -out /tmp/emails` renders every template with its golden data to `<name>.html` (light) and `<name>.dark.html` (with `color-scheme: dark` forced), plus an `index.html`. It sends nothing.
- **Tests:** render tests for each partial; golden update.
- **Branch:** `feat/email-m01-shell`
- **Commits:**
  1. `feat(email): branded layout with lockup, card and footer`
  2. `feat(email): shared partials for buttons, codes, details and callouts`
  3. `feat(email): preheader and footer reason in every template`
  4. `feat(email): emailpreview tool renders every template light and dark`
  5. `test(email): update golden files for the new layout`
- **PR:** `feat(email): branded email shell and building blocks`
  > Every email now uses one branded shell: lockup, a 600 px card, a footer saying why you got it, and light and dark palettes from the brand tokens. Adds the partials the redesigned emails use, plus an `emailpreview` tool that renders every template light and dark without sending anything. Existing templates keep their copy until their own tasks.

## M02 · Sign-in and account emails

- **Emails:**
  - `180:13` E1 sign-in code
  - `180:69` E2 no account
  - `180:109` E3 confirm it's you
  - `180:153` E4 confirm new email
  - `180:194` E5 new sign-in
- **Code:**
  - templates `auth_code`, `auth_no_account`, `reauth_code`, `email_change`, `new_signin`
  - `internal/identity/email_start.go:218-223` (auth_code data)
  - `session/session.go:269` (new_signin data)
- **Effort:** Backend S
- **Do:**
  - Apply the Figma copy and layout.
  - **auth_code:** add `device` (user agent label) and `location` (ED2) to the job data, and render the "Requested from" details. Keep the magic-link button "Sign in to APILens".
  - **new_signin:** add `method` (email code / passkey / Google / SSO) and `location`.
  - **Subject** of E1 stays "Your APILens sign-in code". The code goes in the preheader only.
- **Branch:** `feat/email-m02-sign-in`
- **Commits:**
  1. `feat(identity): device and location in sign-in emails`
  2. `feat(email): redesigned sign-in, re-auth and email-change emails`
  3. `test(email): golden files for sign-in emails`
- **PR:** `feat(email): sign-in and account emails`
  > Sign-in code, no-account, confirm-it's-you, new-email and new-sign-in emails now match the design. Sign-in code and new-sign-in emails show where the request came from, so a request that isn't yours is easy to spot. Figma E1–E5.

## M03 · Security change emails

- **Emails:** `181:80` E6 … `181:404` E12, `181:458` E13 (new)
- **Code:**
  - template `security_change`
  - `catalog.go` (`securityCopy`, `SecurityChange*`)
  - senders: `identity/passkeys.go:279,344`, `twofactor/twofactor.go:256`, `twofactor/manage.go:148,206`, `emailchange/emailchange.go:222`, `recovery/recovery.go:309`
- **Effort:** Backend S
- **Do:**
  - Each change renders:
    - tag "Security";
    - heading;
    - summary;
    - details (Change, Device, IP address, Time);
    - the danger callout "Wasn't you?…";
    - one button (mostly "Open security settings"; E9 "Turn it back on"; E12 "Set up two-step verification").
  - Add `detail` to the data (passkey name, new address) for the Change row.
  - Add `SecurityChangeAuthenticatorReplaced = "authenticator_replaced"` with copy. It is sent by the replace flow once that exists (auth task 26).
- **Branch:** `feat/email-m03-security`
- **Commits:**
  1. `feat(email): security change emails with details and what-if-it-wasnt-you`
  2. `feat(email): authenticator_replaced security change`
- **PR:** `feat(email): security change emails`
  > All seven security notices now share one clear layout: what changed, from where, and what to do if it wasn't you. Adds the copy for "authenticator replaced". Figma E6–E13.

## M04 · Recovery emails, and actually send "recovery ready"

- **Emails:** `181:531` E14 recovery requested, `181:584` E15 recovery ready
- **Code:**
  - `recovery/recovery.go:50,188-236`
  - `internal/email/catalog.go:34-35` (recovery_ready is never enqueued)
  - River jobs in `internal/platform/jobs`
- **Effort:** Backend M
- **Do:**
  - Redesign both templates.
  - When a request is created, schedule a `recovery.ready_email` job for `ready_at` (River `ScheduledAt`). When it runs, re-check that the request is still pending, then send E15.
  - Cancelling or replacing a request makes the scheduled job a no-op.
- **Tests:** job sends only for pending requests; a cancelled or replaced request sends nothing.
- **Branch:** `feat/email-m04-recovery`
- **Commits:**
  1. `feat(identity): email people when their recovery can be finished`
  2. `feat(email): redesigned recovery emails`
- **PR:** `feat: send the recovery-ready email`
  > The recovery screens promised an email when recovery can be finished, but nothing sent it. A scheduled job now sends it at ready_at, only if the request is still pending. Both recovery emails match the design. Figma E14–E15.

## M05 · Invitation lists every project

- **Emails:** `182:249` E16 one project, `182:304` E17 several projects
- **Code:**
  - template `invitation`
  - `controlplane/orgs/invitations.go:587` (project/project_role are empty when there are several)
- **Effort:** Backend S
- **Do:**
  - Pass `projects: [{name, role}]` and render E16 for one project and E17 for several (subject names the project only when there is one).
  - Show the address the invitation was sent to, and the expiry date.
- **Branch:** `feat/email-m05-invitation`
- **Commits:**
  1. `feat(orgs): invitation email lists every project grant`
  2. `feat(email): redesigned invitation email`
- **PR:** `feat(email): invitation shows every project`
  > The invitation email now lists every project and role it grants, plus the org, the role, who sent it, and when it expires. Figma E16–E17.

## M06 · "Someone joined" and the team emails preference (ED4)

- **Emails:** `182:354` E18
- **Code:**
  - `orgs/invitation_accept.go` (accept)
  - `identity/account/account.go:55-56` (preferences)
  - Account › Preferences page `apps/ui/src/app/settings/...`
- **Effort:** Backend S · UI S
- **Do:**
  - New template `invitation_accepted` to the inviter after a successful accept, not for someone who was already a member.
  - New preference `team_emails` (default on), with a toggle next to the existing security emails toggle.
- **Branch:** `feat/email-m06-joined`
- **Commits:**
  1. `feat(orgs): tell the inviter when someone joins`
  2. `feat(ui): team emails preference`
- **PR:** `feat: email the inviter when someone joins`
  > Inviters get a short note when their invitation is accepted, and can turn these off under Preferences. Figma E18.

## M07 · Org requires two-step email

- **Emails:** `182:398` E19
- **Needs:** auth task 29 (org `require_two_factor` policy).
- **Effort:** Backend S
- **Do:** when the policy turns on, enqueue `org_two_factor_required` for each member without a second factor (batched; at most one per member per org per day).
- **Branch:** `feat/email-m07-org-2fa`
- **Commits:**
  1. `feat(orgs): email members when two-step becomes required`
- **PR:** `feat(email): tell members when two-step verification becomes required`
  > Members without two-step verification hear about a new org requirement by email before they are blocked at sign-in. Figma E19.

## M08 · Project emails

- **Emails:**
  - `182:448` E20 project change (one layout, 7 kinds)
  - `182:498` E21 deletion scheduled
  - `182:549` E22 key expiring
- **Code:**
  - templates `project_change`, `project_deletion_scheduled`, `api_key_expiring`
  - `catalog.go` `projectChangeCopy`
  - `controlplane/notify/notify.go:129-135`
  - `apikeys/expiry.go:133`
- **Effort:** Backend S
- **Do:**
  - **Layout:** details rows; E21 gets the danger strip and "Restore project"; E22 gets "Rotate key".
  - **Footer:** "Turn off project emails" linking to Preferences, except on deletion emails.
- **Branch:** `feat/email-m08-project`
- **Commits:**
  1. `feat(email): redesigned project change, deletion and key-expiry emails`
- **PR:** `feat(email): project emails`
  > Project emails now show the project, key, who did it and when in a details table, with one clear action. Figma E20–E22.

## M09 · Alert and incident emails, with unsubscribe

- **Emails:**
  - `182:605` E23 firing
  - `182:659` E24 resolved
  - `182:713` E25 incident opened
  - `182:770` E26 incident resolved
- **Code:**
  - templates `alert_triggered`, `alert_resolved`, `incident`
  - `internal/alerts/notification.go:243-248`
  - `internal/query/alerts_sender.go:64`
  - `internal/email/email.go` (headers)
- **Effort:** Backend M · UI S
- **Do:**
  - **Sender and subject:** send from `alerts@` (config `email.alerts_from`). Subjects start with a state prefix: `[Firing]`, `[Resolved]`, `[INC-42 opened]`.
  - **Layout:** metric box with severity colour, severity strip, details.
  - **Unsubscribe:**
    - Per-recipient unsubscribe token for the rule or project.
    - `List-Unsubscribe` and `List-Unsubscribe-Post` headers.
    - "Stop these emails" link to a public confirm page (`/unsubscribe/{token}`, a minimal page in the auth layout).
    - Unsubscribing removes that address from the rule's email channel.
- **Branch:** `feat/email-m09-alerts`
- **Commits:**
  1. `feat(email): redesigned alert and incident emails`
  2. `feat(alerts): one-click unsubscribe for alert emails`
  3. `feat(ui): unsubscribe confirmation page`
- **PR:** `feat: alert emails you can read at a glance, and leave`
  > Alert and incident emails lead with their state and the number that matters, and colour by severity. Every alert email can now be unsubscribed in one click (List-Unsubscribe and a footer link). Figma E23–E26.

## M10 · Welcome email (ED3)

- **Emails:** `182:833` E27
- **Code:** org create path (`apps/ui/src/app/(auth)/onboarding/welcome/actions.ts` → identity/controlplane create org)
- **Effort:** Backend S
- **Do:**
  - Send once per user after their first organization is created; record `welcome_sent_at` to avoid repeats.
  - **Steps:** create a project, add the SDK (`pip install 'apilenss[fastapi]'`), watch the first request.
  - **Reply-to:** `email.support_email` when set.
- **Branch:** `feat/email-m10-welcome`
- **Commits:**
  1. `feat(email): welcome email after the first organization`
- **PR:** `feat(email): welcome email`
  > New users get one welcome email with the three steps to their first request, and a human reply-to when support is configured. Figma E27.

## M11 · Account deletion email

- **Emails:** `182:893` E28
- **Code:** `identity/account/account.go:189-228` (Delete schedules deletion and sends nothing)
- **Effort:** Backend S
- **Do:**
  - Send `account_deletion_scheduled` with `delete_after` when the account is deleted. It is always sent, ignoring preferences.
  - "Restore my account" links to sign-in with `?email=` (restore is offered after the code, as today).
- **Branch:** `feat/email-m11-account-deletion`
- **Commits:**
  1. `feat(identity): email when an account is scheduled for deletion`
- **PR:** `feat(email): confirm account deletion by email`
  > Deleting an account now sends a confirmation with the date it is removed for good and a way to restore it. It also warns the owner if they didn't do it. Figma E28.

## M12 · Docs

- **Code:**
  - `internal/email/templates/README.md`
  - `docs/architecture/auth-flow.md` (email touchpoints)
  - `apps/docs` (alert email + unsubscribe)
- **Effort:** S
- **Branch:** `docs/email-m12`
- **Commits:**
  1. `docs(email): template rules, partials and the send matrix`
- **PR:** `docs: email templates and when we send them`
  > Documents the shell, the partials, the preview tool and the full send matrix (Figma 183:587).
