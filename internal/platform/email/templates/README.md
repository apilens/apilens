# Email templates

Each email is `<name>.txt.tmpl` (text/template: the plain-text body, plus a
`{{define "subject"}}` block) and `<name>.html.tmpl` (html/template: the HTML
alternative). `layout.txt.tmpl` and `layout.html.tmpl` are parsed into every
template of the same kind. Templates run with `missingkey=error`, so a job
missing data fails instead of sending a half-filled email. Read an optional
key with `index . "key"`: it gives nil when the key is missing, and every
partial and helper treats nil as "leave it out".

The `email.send` job (`internal/platform/email`) renders a template by name with the
job's `data` map and sends it with the configured provider. The built-in
templates and their data keys are listed in `catalog.go`; keep it in sync.
The design is Figma page 6.2 Emails (file `3l2Rg6sLHuIB8eOZ0Jw9Lj`), and
each template's first line names its frame.

## The shell

`layout.html.tmpl` draws every email the same way: a grey page, the lockup
(`email.logo_url`, or the text wordmark), a 600 px white card, and a footer
with the reason, optional links and "APILens · API observability for teams ·
apilens.ai". A page defines these blocks:

| Block | Required | What |
|---|---|---|
| `subject` | yes (text file) | The subject line, sentence case, no full stop. |
| `preheader` | yes (HTML file) | The inbox preview line: the key fact. |
| `content` | yes | The card. Write it with the partials below. |
| `reason` | yes | "You're getting this because …". |
| `footer_links` | no | `{{template "links" (list (dict "href" … "label" …) help)}}`. |
| `strip` | no | `{{template "strip_bar" "danger"}}`: the 4 px severity bar. |

Tables and inline styles carry the light design (some clients drop
`<style>`); the `<style>` block only adds the dark palette through the
`ap-*` classes. Colours are the brand tokens (`apps/ui/src/styles/tokens.css`).

## Partials

Every partial has an HTML and a text version with the same name and
arguments, so the `content` block is the same in both files.

| Partial | Argument | Draws |
|---|---|---|
| `tag` | `dict "label" "tone"` | A pill above the heading. |
| `heading` | text | The card's title. |
| `para` | text | A body paragraph. |
| `note` | text | Secondary text, fine print. |
| `button` | `dict "href" "label" "kind"` | `primary`, `secondary` or `danger`. One primary per email. |
| `textlink` | `dict "text" "label" "href"` | Text with a link, for a second action. |
| `code` | 6 digits | The code box, "482 913". |
| `details` | `rows "Label" value …` or `pairs list "name" "role"` | Label/value rows; empty values are left out. |
| `callout` | `dict "text" "tone"` | A coloured note. |
| `metric` | `dict "value" "caption" "tone"` | The number that matters. |
| `list` | `list "a" "b"` | A bulleted list. |
| `steps` | `list (dict "title" "detail" "code") …` | Numbered steps. |
| `strip_bar` | tone | The severity bar, for the `strip` block. |
| `links` | list of `dict "href" "label"` | Footer links; nil entries are skipped. |

Tones are `neutral`, `accent`, `success`, `warning`, `danger` and `info`
(`partials.go`). An unknown tone or button kind fails the render.

## Functions

`link PATH [KEY VALUE]…` builds an absolute URL on `identity.public_ui_url`
(jobs pass tokens, never URLs). `seg` escapes a path segment. `datetime`,
`date`, `daytime` and `day` format a time in UTC ("10 Dec 2026, 14:58 UTC",
"10 Dec 2026", "10 Dec, 14:58 UTC", "10 Dec"). `security` and `project`
return the copy of a `security_change` or `project_change` value. `help` is
the "Get help" footer link (`email.support_email`), nil when unset; `support`
is that address. Helpers for the partials: `dict`, `list`, `rows`, `pairs`,
`steps_of`, `append`, `count`, `cap`, `a` (a/an), `who`, `dot`, `approx`,
`projects`, `above`/`back` (alert thresholds in words) and `impact`.

## Rules

- Subjects in sentence case, no exclamation marks, no "Oops".
- The preheader adds the key fact; the footer says why the email came, and
  how to stop it when it can be stopped.
- No tracking pixels. The only image is the configured logo.
- Security and sign-in emails can't be turned off. Project emails follow
  `security_emails`, "someone joined" follows `team_emails`, and alert
  emails carry List-Unsubscribe.
- Alert and incident emails come from `email.alerts_from` when set; the
  welcome email replies to `email.support_email`.

## Preview and goldens

`go run ./cmd/emailpreview -out /tmp/emails` renders every email (and every
variant) light and dark, plus the plain text and an index page. It sends
nothing.

Golden files live in `internal/platform/email/testdata/golden`. After changing a
template, run `go test ./internal/platform/email -update` and review the diff.

## When we send each email

Figma `183:587`.

| Email | Template | Trigger | Recipient | Can turn off |
|---|---|---|---|---|
| Sign-in code | `auth_code` | Sign in or sign up with email | The address typed | No |
| No account | `auth_no_account` | A code asked for an unknown address | The address typed | No |
| Confirm it's you | `reauth_code` | Email re-auth before a sensitive change | Account email | No |
| Confirm new email | `email_change` | Email change requested | New address | No |
| New sign-in | `new_signin` | Sign-in from an unseen device or network | Account email | No |
| Security changes | `security_change` | Passkey added or removed, two-step on, off or replaced, backup codes, email changed, recovered | Account email | No |
| Recovery requested | `recovery_requested` | Recovery request | Account email | No |
| Recovery ready | `recovery_ready` | When the request's waiting period ends | Account email | No |
| Invitation | `invitation` | Invite or resend | Invited address | No |
| Someone joined | `invitation_accepted` | Invitation accepted | Inviter | Yes, team emails |
| Org requires two-step | `org_two_factor_required` | The org turns on its two-step rule | Members without a second factor (once a day at most) | No |
| Project change | `project_change` | API key created, rotated or revoked; default access; pause, resume, restore | Project admins except who did it | Yes, project emails |
| Project deletion | `project_deletion_scheduled` | Project deleted | Project admins | No |
| API key expiring | `api_key_expiring` | About 7 days before expiry | Project admins | Yes, project emails |
| Alert firing / resolved | `alert_triggered`, `alert_resolved` | Rule fires or clears | The rule's email channels | Per address and channel |
| Incident | `incident` | Incident opened, reopened or resolved | The rule's email channels | Per address and channel |
| Welcome | `welcome` | First organization created | Account email | No, sent once |
| Account deletion | `account_deletion_scheduled` | Account deleted | Account email | No |
