# Identity

The `identity` role is APILens' built-in identity provider: email codes and
magic links, passkeys, TOTP, OAuth/OIDC sign-in, sessions and invitations
(ADR 0005). This page documents how sign-in works end to end, the tokens it
issues, how memberships reach SpiceDB (ADR 0006), the capabilities vocabulary
the UI gates on, and the contract every identity endpoint shares (errors).

Security controls per flow live in the
[identity threat model](../security/identity-threat-model.md); self-host
configuration lives in [`deploy/README.md`](../../deploy/README.md) and the
docs site (`apps/docs/content/(docs)/(self-host)/self-host/*`).

## Status

Identity landed over milestone M2; M4 added project roles, default access,
the scoped audit log, re-authentication and the project lifecycle. The table
says what is on `v2` today and names the issues that built each piece; a
change to one of them updates this page in the same pull request.

| Piece | State |
|---|---|
| `identity` and `api` role targets, `IdentityConfig`, `EmailConfig`, `AuthzConfig` | done |
| Error catalogue (`problem+json` + `code`), CORS/CSRF posture, auth rate limits | done |
| Signing-key storage (`00003_signing_keys.sql`, AES-256-GCM with the KEK) | done |
| `users`, `audit_events`, `sessions` tables; audit recorder | done |
| `email.send` River job, `smtp` and `log` providers | done |
| `GET /api/v1/auth/providers`, Google OIDC sign-in | done |
| SpiceDB schema, Go client (fail-closed, ZedTokens), SpiceDB in compose/Helm | done |
| UI: encrypted session cookie, auth gate, `/api/auth/*` Route Handlers, refresh coalescing | done |
| Key rotation and JWKS, access-token issuer, session verifier (#233–#236) | done |
| Refresh rotation and logout (#238) | done |
| Email code and magic link (#248–#254) | done |
| Browser sign-in callback and handoff for Google and SSO | done |
| Passkeys (#261–#265), TOTP and recovery (#266–#270) | done |
| `GET/PATCH/DELETE /api/v1/users/me` (#245) | done |
| Device labels, `GET /api/v1/users/me/sessions` (#271) | done |
| Change email with verification of the new address (#274) | done |
| Session revocation and the access-token `sid` denylist (#272) | done |
| New-device alerts, purge of deleted accounts (#273, #275) | done |
| Orgs, members, invitations, projects, API keys (#276–#287) | done |
| Outbox relay, reconciler, `authz.Require`, capabilities (#291–#296) | done |
| Per-org OIDC SSO (#297–#300) | done |
| OIDC provider skeleton: discovery, authorize, token, userinfo, client credentials (#301), behind `identity.oidc_provider.enabled` | done |
| First-admin CLI `apilens user create` / `user magic-link` (#353) | done |
| M4: project roles and default access: ADR 0009 (#764), schema (#765), `project_members` and `projects.default_access` (#766), outbox topics and relay (#767), backfill and reconciler (#768) | done |
| M4: `GET /projects/{slug}/access` (#769), SpiceDB guards on project handlers (#770), user context `access.manage`, `audit.read` and the effective role (#771), restricted projects in the query API (#772) | done |
| M4: grant, change and remove a project role; set default access (#778); invitations carry project roles (#779) | done |
| M4: audit scope, target, request id and changes (#776, #777), the missing project events (#782), list (#783) and CSV export (#784), retention job (#785) | done |
| M4: `auth_time` and the recent sign-in rule (#793), re-authentication without signing out (#797) | done |
| M4: emails to project admins about sensitive changes (#798) | done |
| M4: project lifecycle: pause (#792), slug rename (#794), delete and restore (#795), purge (#796); see [`project-lifecycle.md`](project-lifecycle.md) | done |
| Phase A auth fixes: one "keep me signed in" for the code, OAuth, SSO and passkeys (their handoffs echo `remember`; the magic link still always takes the long session, Phase B), `providers.sso` follows the connections, account deletion blocked while sole owner (`orgs.Ownership`), join domains and SSO connection domains must be the admin's own verified domain (or one the organization already allows) and listed by no other organization, Traffic as the default home, create organization and project pages | done |

## Components

```
browser ──► web (apps/ui, Next.js) ──server-side──► identity  (/api/v1/auth/*)
  │            │  encrypted httpOnly cookie            api       (/api/v1/users, /orgs, /projects)
  │            │  {access, refresh, user}              query     (/api/v1/... reads)
  │            ▼                                          │
  └──► OAuth / SSO provider ──callback──► identity        ├── Postgres  (source of truth, outbox)
                                                          ├── Valkey    (rate limits, OAuth state,
                                                          │              handoff codes, denylist)
                                                          └── SpiceDB   (permissions, via outbox relay)
```

- **The browser never holds a token.** `web` calls identity from Route
  Handlers (`apps/ui/src/app/api/auth/*`) and keeps the session bundle in an
  AES-256-GCM sealed, `httpOnly`, `SameSite=Lax` cookie
  (`apps/ui/src/lib/session.ts`). Identity itself sets no cookies.
- **Only identity holds signing keys.** Keys are stored encrypted with
  `identity.key_encryption_key`; every other role verifies access tokens
  locally against `GET /.well-known/jwks.json`.
- **Top-level navigations only.** The browser reaches identity directly only
  for OAuth/SSO redirects (`…/start`, `…/callback`) and the magic-link
  fallback. CORS is off unless `identity.cors_origins` is set.

## Sign-in flows

Every successful sign-in, whatever the method, ends in the same **session
bundle**:

```json
{
  "access_token": "<RS256 JWT>",
  "refresh_token": "<opaque, 32 random bytes, base64url>",
  "expires_in": 900,
  "user": { "id": "…", "email": "…", "email_verified": true, "…": "…" },
  "next": "/my-project"
}
```

or, when the user has confirmed TOTP and the method was not a passkey, in
`{"status": "2fa_required", "pre_auth_token": "…", "next": "…"}`.

### Email code and magic link

1. `POST /api/v1/auth/email/start` `{email, intent: signin|signup, next?, remember?}`
   answers `200 {sent: true, retry_after}` whether or not the account
   exists. Within the 30 s cooldown (per address and intent) no new email is
   sent and the answer is `429 resend_cooldown` with the remaining wait as
   `retry_after` (and `Retry-After`); the earlier email still works. Unknown
   addresses get a row too, so the cooldown reveals no account. Otherwise identity
   issues a 6-digit code and a 256-bit link token (both stored as SHA-256,
   15 min, single use; a new issue invalidates older ones) and enqueues the
   `auth_code` email. For `intent=signin` with no account, the email says so
   and offers a sign-up link instead.
2. The user either types the code on `/verify`, which posts
   `POST /api/v1/auth/email/verify` `{email, code, remember}`, or opens the link
   `{public_ui_url}/verify?token=…&email=…`, which `web` exchanges server-side with
   `POST /api/v1/auth/email/verify-link` `{token, remember}`.
   `GET /api/v1/auth/email/link?token=` redirects to the UI without consuming
   the token, for clients that hit identity directly. Using the link consumes
   the email (its code stops working too); a used, superseded or unknown link
   answers `invalid_token`, an expired one `code_expired`. The link token is
   never logged or audited.
3. Five wrong codes lock the token (`too_many_attempts`). Each counted wrong
   guess answers `invalid_code` with `attempts_left` (4, 3, 2, 1); the count
   lives on the row, so reloading `/verify` does not reset it. An uncounted
   `invalid_code` (no outstanding email, or an expired one) has no
   `attempts_left`. A code whose email was already used (by its link or its
   code) or superseded by a resend answers `code_used` while that email would
   still have been live, and counts no attempt. On success the user
   is found or created (`email_verified_at` set, `user.created` audited on
   first sign-in) and gets a session with `amr: ["email"]` (`remember` picks
   the 30-day or 24-hour lifetime), or `2fa_required` when TOTP is confirmed.
   Either answer carries the `next` stored with the email. A wrong, used,
   expired or unknown code is audited as `login.failed`; a session as `login.succeeded`.
   Code checks are rate-limited per address
   (`identity.rate_limits.code_verify_per_email`).

### Google

Set both `identity.google.client_id` and `identity.google.client_secret` to enable
Google sign-in. Register `{identity.issuer}/api/v1/auth/google/callback` as the
redirect URI. `GET /api/v1/auth/providers` reports whether Google is configured
so the UI can show "Continue with Google". Both Google endpoints return 404
when it is disabled.

1. The UI goes through `GET /auth/start` to add the required browser `binding`
   described under Per-org SSO below. `GET /api/v1/auth/google/start` takes
   `binding`, optional `next` and `remember`, and redirects to Google with
   the `openid`, `email` and `profile` scopes. It stores the single-use
   state, PKCE verifier, nonce and binding in Valkey for 10 minutes. Start is
   rate-limited per IP (`identity.rate_limits.oauth_start_per_ip`).
2. `GET /api/v1/auth/google/callback` consumes the state, exchanges the code
   with PKCE and verifies the ID token (signature, issuer, audience, expiry
   and nonce). Identity finds or creates the user by Google's verified email
   (`FindOrCreateByVerifiedEmail`, source `google`). There is no linked
   identities table.
3. The callback redirects to the UI at `/auth/callback?code=…`. The UI posts
   the one-time code and the starting browser's binding nonce to
   `POST /api/v1/auth/handoff` within 60 seconds. The handoff carries a session
   with `amr: ["google"]` or `2fa_required` if the user has confirmed TOTP.

Callback failures redirect to `/sign-in?error=<code>`. The code is
`sso_required` for an SSO-enforced domain, `account_deleting` for an account
in its deletion grace period, `oauth_email_unverified` for an unverified or
invalid email, and `oauth_denied` if Google returns an error such as a user
cancelling. Other callback errors are `oauth_state_mismatch`, `invalid_request`
and `internal_error`.

GitHub sign-in was removed. Migration `00051_drop_oauth_identities.sql` dropped
the `oauth_identities` table. The branch before removal is archived as
`archive/google-github-oauth`. The audit kinds `oauth.linked` and `oauth.unlinked`
remain for existing events and have no writer.

### Passkeys

Passkeys are discoverable WebAuthn credentials bound to
`identity.webauthn.rp_id`. Sign-in is
`POST /api/v1/auth/passkeys/login/options` → browser ceremony →
`POST /api/v1/auth/passkeys/login/verify` `{challenge_id, response, remember, next}`
(`internal/controlplane/identity/passkey_login.go`, `internal/controlplane/identity/passkey/login.go`).
Both are public and rate-limited per IP (`passkey_login_per_ip`). Options are
discoverable (no `allowCredentials`), so the sign-in page can offer "Continue
with a passkey" and conditional UI without an email; an optional `email` hint
lists that account's passkeys in `allowCredentials` (an unknown address gets
discoverable options). Verify resolves the user from the credential id and
its user handle (the user id), answers `passkey_unknown` for an unregistered
credential and `passkey_failed` for a used challenge, a bad assertion or a
signature counter that did not advance (possible clone; audited as
`login.failed`). It stores the new counter, backup state and `last_used_at`.
A passkey is phishing-resistant and user-verifying, so it **skips** the TOTP
step (`amr: ["passkey"]`) and answers the session bundle with `next` echoed.
Verify takes an optional `email`, the address typed on the sign-in page: when
the passkey belongs to another account it answers `409
passkey_account_mismatch` with that account's `email` and a `pending_token`
(32 random bytes in Valkey under their own prefix for `identity.pre_auth_ttl`,
single use) instead of a session, so a person is never switched to another
account silently. `POST /api/v1/auth/passkeys/login/confirm`
`{pending_token}` then answers that account's session bundle with the
`remember` and `next` of the verify request; an unknown, expired or used token
answers `invalid_token`. Verify (and confirm) refuse an account at a domain whose
organization enforces single sign-on with `403 sso_required`, carrying the
organization's `start_url` and the account's `email`, using the same
`SSOEnforcement` check as the email start: a passkey never stands in for the
identity provider (audited as `login.failed`, reason `sso_required`).
Registration (`…/register/options`, `…/register/verify`) requires a session
signed in less than `identity.sensitive_action_max_age` ago
(`authz.RequireRecentAuth`, `reauth_required` otherwise): a passkey is a
second factor that skips TOTP at sign-in and survives "sign out everywhere",
so a stolen session must not be able to add one.

Security settings manage the signed-in user's passkeys
(`internal/controlplane/identity/passkeys.go`, `internal/controlplane/identity/passkey/manage.go`):
`GET /api/v1/users/me/passkeys` lists them oldest first (name, authenticator
vendor from the AAGUID table, backup state, created and last used),
`PATCH /api/v1/users/me/passkeys/{id}` `{name}` renames one (audited as
`passkey.renamed`) and `DELETE /api/v1/users/me/passkeys/{id}` removes one
(audited as `passkey.removed`; the user is emailed a `security_change`
alert). Another user's passkey id answers `410 passkey_gone`, exactly like an
unknown or already removed one.

### Two-factor (TOTP) and backup codes

When TOTP is confirmed, email, social and SSO sign-ins answer `2fa_required`
with a `pre_auth_token`: 32 random bytes in Valkey for
`identity.pre_auth_ttl` (5 min), at most 5 attempts. It is not a JWT and
signs in at one endpoint only: `POST /api/v1/auth/2fa/exchange`
`{pre_auth_token, code | backup_code}`, which returns the session bundle with
`totp` (or `backup_code`) appended to `amr`. `POST /api/v1/auth/2fa/pending`
`{pre_auth_token}` answers `active` (with `expires_in` and `attempts_left`) or
`expired` without counting an attempt, so the 2FA page can check its sign-in
on load instead of showing a dead form. An active answer also carries `recovery`
(`pending` or `ready`, with `ready_at`) when the user already has an account
recovery request open, so the step can say so rather than offer a new one. Enabling TOTP returns 10 single-use
backup codes once. TOTP secrets are encrypted with the KEK.

**Exchanging** (`internal/controlplane/identity/twofactor_exchange.go`) counts the attempt
atomically in Valkey (a Lua script) before the factor is checked, so parallel
guesses cannot exceed the cap. A wrong code or backup code answers
`invalid_code`; a backup code of the user's that was already spent answers
`backup_code_used`. An authenticator code signs in once: the 30-second
step of the last accepted code is kept in `user_totp.last_used_step`, and a
code of that step or an earlier one answers `code_used` (a replay). Every
refusal counts as an attempt; the fifth one answers `too_many_attempts` and
deletes the token, so the sign-in starts over. Exchanges are also limited
per user across all their pre-auth tokens (`second_factor_per_user`, 429
`rate_limited`): anyone with the first factor can mint fresh tokens, so the
per-token cap alone would not stop a brute force of the 6-digit code. An
unknown, expired or used token answers `invalid_token`. A used backup code gets `used_at`, and the answer then carries
`backup_codes_remaining` so the UI can remind people to make new ones; on success
the token is deleted (single use), the session keeps the first step's
`remember` and `next`, and `login.succeeded` records `method` (the first
factor), `second_factor` and `amr`.

**Trusted browsers** (`internal/controlplane/identity/twofactor/trusted.go`,
`internal/controlplane/identity/twofactor_trusted.go`). An exchange with `trust_browser`
also answers `trusted_browser_token` (32 random bytes) and
`trusted_browser_expires_at` (30 days); `trusted_browsers` stores only the
token's SHA-256. The UI keeps it in an httpOnly cookie and, when a later
sign-in answers `2fa_required`, sends it with the pre-auth token to
`POST /api/v1/auth/2fa/trusted`, which signs in without a second factor
(`amr` is the first factor's only; `login.succeeded` records
`second_factor: trusted_browser`). An unknown, expired or other account's
token answers `invalid_code` and leaves the pending sign-in, with all its
attempts, to `/exchange`. Trust rows reference `user_totp`, so turning 2FA
off and account recovery drop them by cascade. Replacing the authenticator
updates that row in place, so `ConfirmReplace` deletes them itself.
Signing out of sessions from elsewhere deletes them as well: "sign out
everywhere", "sign out other sessions" and ending one session from the
list. A trusted browser is not tied to a session, so these forget every
trusted browser of the user (signing out of the current session keeps
them). `TwoFactor.TrustAllowed` decides whether trust is allowed at all: a
member of an organization with `require_two_factor` is asked for the second
factor every time, so `/pending` leaves out `trust_allowed`, the exchange
issues no token and `/trusted` refuses.

**Enabling** (`internal/controlplane/identity/twofactor.go`, `internal/controlplane/identity/twofactor`)
is two session-authenticated calls. `POST /api/v1/auth/2fa/enable` needs a
sign-in less than 10 minutes old (`reauth_required` otherwise), generates a
secret (issuer `APILens`, account the user's email), stores it unconfirmed
(AES-256-GCM under the KEK, bound to the user id) and returns
`{secret, otpauth_uri, pending_id}`; calling it again before confirming
replaces the pending secret. `POST /api/v1/auth/2fa/verify`
`{code, pending_id?}` answers `pending_replaced` when `pending_id` (a short
fingerprint of the secret) no longer names the pending one, because setup
was started again in another tab; otherwise it checks the code with
one period of skew, confirms the secret and returns `{backup_codes}`: 10
`xxxx-xxxx` codes, stored only as SHA-256 hashes salted with the user id. It
audits `totp.enabled` and enqueues the `security_change` email in the same
transaction. Both answer `already_enabled` once 2FA is on.

**Managing** (same files, `internal/controlplane/identity/twofactor/manage.go`). All three
calls need the session to be current (not revoked or expired;
`session_expired` otherwise). `GET /api/v1/auth/2fa/status` returns
`{enabled, confirmed_at, backup_codes_remaining}` (a pending, unconfirmed
secret counts as off). The two that weaken or reset the second factor always
need a fresh one in the request, so a stolen session alone cannot touch 2FA:
`POST /api/v1/auth/2fa/disable` `{code | backup_code}` (exactly one) deletes
the secret and every backup code, audits `totp.disabled` (metadata `method`)
and enqueues the `security_change` email (`totp_disabled`);
`POST /api/v1/auth/2fa/backup-codes/regenerate` `{code | backup_code}`
(exactly one; someone without their phone can use a backup code) replaces the backup
codes with 10 new ones, returned once, and enqueues the `security_change`
email (`backup_codes_regenerated`). Each runs in one transaction that locks
the confirmed `user_totp` row. A wrong code or a wrong or spent backup code
answers `invalid_totp`; `not_enabled` when 2FA is off.

**Replacing the authenticator app** (`internal/controlplane/identity/twofactor/replace.go`)
keeps 2FA on. `POST /api/v1/auth/2fa/replace` needs a sign-in less than 10
minutes old, generates a new secret and stores it in
`user_totp.pending_secret_enc` beside the confirmed one, returning
`{secret, otpauth_uri, pending_id}`; sign-in keeps using the old secret.
`POST /api/v1/auth/2fa/replace/verify` `{code, pending_id?}` checks a code
from the new app and swaps the secret in, so the old app stops working at
once; backup codes are kept. It audits `totp.replaced` and enqueues the
`security_change` email (`totp_replaced`). Verify, replace verify, disable and
regenerate share one per-user rate limit
(`identity.rate_limits.second_factor_per_user`).

**Organizations requiring 2FA.** Owners and admins set
`require_two_factor` on an organization (`PATCH /api/v1/orgs/{slug}`,
audited as `org.updated`). A second factor is a confirmed authenticator app
or a passkey. Every access token identity issues (sign-in, refresh,
re-authentication) asks `twofactor.Policy`: when an organization of the user
requires 2FA and they have no second factor, the token carries
`setup_2fa: true`, and `identity.TwoFactorSetupGate` (right after
`authn.Middleware`) answers 403 `two_factor_required` to every operation
outside `/api/v1/auth` and `/api/v1/users/me`. The first token issued after
they set one up (the UI refreshes) is unrestricted. `GET
/api/v1/users/me/context` reports `two_factor_setup_required` and each
organization's `require_two_factor`. While an organization requires it,
turning the authenticator app off without a passkey, or removing the last
passkey without the app, answers 403 `two_factor_required`; both take a
per-user advisory lock first so two concurrent removals cannot leave the
user without a factor. Account recovery still turns 2FA off: the next
sign-in is then restricted to setting it up again.

**Lost device.** `POST /api/v1/auth/recovery/request` `{email}` always answers
200 `{sent: true}`, except for an address whose organization enforces single
sign-on: that answers `sso_required` with `start_url`, because such accounts
recover through their identity provider and admin (it reveals the domain's
policy, as email sign-in does, never an account). When the address has an active account with TOTP on, it
stores a request (`recovery_requests`, token stored as SHA-256 only), cancels
the user's older pending ones, audits `recovery.requested` and emails
`recovery_requested` with a cancel link. The request is ready
`identity.recovery_delay` (24 h) later; a `recovery.ready` job scheduled at
`ready_at` then emails `recovery_ready` with the links to finish or cancel,
unless the request was cancelled, replaced or confirmed first (the job
carries the raw token, as the first email's job does, since only its hash is
stored). `GET …/recovery/status?token=` answers
`{status: pending|ready|confirmed|cancelled, requested_at, ready_at}`.
`POST …/recovery/confirm` `{token}` before `ready_at` answers
`recovery_not_ready` (409, `retry_after`); after it, in one transaction, it
deletes the TOTP secret and backup codes, revokes every session
(`account_recovered`), audits `recovery.confirmed` and `totp.disabled`
(metadata `method: recovery`) and enqueues the `security_change` email
(`recovery_completed`), then answers a fresh session (`amr: ["email"]`) with
`landing: "two_factor_setup"`, so the UI lands on "set it up again".
`POST …/recovery/cancel` `{token}` stops a pending request (audited
`recovery.cancelled`; repeating it is a no-op). An unknown, used or cancelled
token answers `invalid_token`. All four are rate-limited per IP
(`recovery_per_ip`), and request per address (`recovery_request_per_email`)
too (`internal/controlplane/identity/recovery.go`, `internal/controlplane/identity/recovery`).

### Per-org SSO (OIDC)

An org owner configures one OIDC connection (issuer, client ID, secret,
domains, `enforce`, `default_role`). `GET /api/v1/auth/sso/lookup?email=`
tells the sign-in page whether the email's domain has SSO and whether it is
enforced: `{sso, enforced, org_name?, start_url?}`. It looks up only the
domain, never the account, and reveals only the organization's display name
(accepted: that domain's sign-in page shows it anyway). Public mailbox
domains (gmail.com, outlook.com, yahoo.co.uk, …) never match, even if a
connection lists them. It is rate-limited per IP
(`identity.rate_limits.sso_lookup_per_ip`, 60 / 15 min).
`GET /api/v1/auth/sso/{org}/start` → IdP →
`GET /api/v1/auth/sso/{org}/callback` shares the state, PKCE, nonce and
handoff flow with Google sign-in (`internal/controlplane/identity/sso.go`). The
provider's endpoints come from OIDC discovery on the connection's `issuer`
(cached per issuer); the redirect URI registered with it is
`{issuer}/api/v1/auth/sso/{org}/callback`. Start takes `next`, `remember`,
`login_hint` (forwarded to the provider) and the required `binding` (see
below), is rate-limited per IP
(`oauth_start_per_ip`) and answers 404 for an organization without a
connection. The callback decrypts the client secret (AES-GCM under the
identity key-encryption key, bound to the org id), verifies the `id_token`
(signature, issuer, audience = client ID, expiry, nonce) and reads `email`:
`email_verified` must be `true` (false or absent is `oauth_email_unverified`),
and an email outside the connection's `domains` that the organization has
verified by DNS (or at a public mailbox provider) is `forbidden`. The user is
found by email or created (`source: sso`). An account that already exists is
only signed in when it is a member of the connection's organization;
otherwise the callback redirects with `sso_account_not_linked` and the
account is left untouched, so an organization's provider cannot take over an
account made some other way (#1278). A new user joins the org with
`default_role` (just-in-time; the
membership and its `membership.upserted` outbox row commit together). The
session has `amr: ["sso"]` (or the sign-in answers `2fa_required`), the
connection's `last_login_at` is set, and `login.succeeded` is audited with
`method: sso`, `org_id` and `joined`. With `enforce` on, email sign-in for
those domains (`POST /auth/email/start`) answers 403 `sso_required` with the
org's `start_url`, and Google sign-in redirects to
`/sign-in?error=sso_required`.

Every browser sign-in is bound to the browser that started it (login CSRF
guard, #1278 M5). The UI never links straight to a start endpoint: it goes
through its own `GET /auth/start?to=<start url>`, which keeps a random nonce
in the httpOnly, `SameSite=Lax` cookie `apilens_signin_binding` (30
minutes, reused while it lives so parallel tabs share it) and
redirects to the start URL with `binding=<base64url SHA-256 of the nonce>`.
Google and SSO start refuse a missing or malformed `binding`
(`invalid_request`); it rides in the sign-in state into the handoff, and
`POST /auth/handoff` takes `{code, binding: <nonce>}` and answers 403
`browser_mismatch` (the code is spent either way) unless the nonce hashes to
it. So a handoff code an attacker got from their own sign-in cannot sign a
victim into the attacker's account: the victim's browser holds a different
nonce, and `/auth/callback` (and `POST /api/auth/handoff`) sends it to
`/sign-in?error=browser_mismatch`.
The magic link (`/verify?token=`, `POST /auth/email/verify-link`) is not
bound: sign-in emails carry only the 6-digit code, and the only link issuer
is the operator CLI (`apilens user magic-link`), whose link has no starting
browser by design.

Owners manage the connection with `GET/PUT/DELETE /api/v1/orgs/{slug}/sso`
(api role, `internal/controlplane/api/sso.go`, `orgs.SSOConnections`). The
client secret is write-only: it is sealed under the identity KEK on save, a
read shows `********`, and a PUT that omits it (or sends the mask) keeps it.
Reads also return the `redirect_uri` to register with the provider and the
`start_url`. Turning `enforce` on needs the caller to have signed in through
the connection since it was created (a `login.succeeded` with `method: sso`
and the org's `org_id`, also after a second factor) or it answers
`sso_untested`; a domain another organization already enforces answers
`sso_domain_taken`. A domain newly listed on the connection must be verified
by DNS first (`domain_not_owned`); domains listed before verification existed
stay, but the sign-in, the SSO lookup and enforcement ignore them until they
are verified.

**Domain verification.** An organization's email domains
(`allowed_domains`, Organization settings) start pending, each with a random
token. An owner or admin adds a TXT record `apilens-verification=<token>` on
the domain itself and calls `POST /api/v1/orgs/{slug}/domains/{domain}/verify`,
which looks the record up (5 s timeout, rate-limited per user) and marks the
domain verified (`org_domain_verifications`, migration 00093). At most one
organization holds a domain verified; verifying takes it off the lists and
SSO connections of organizations that only claimed it (audited as
`org.domain_verified` with `released_from`). Only a verified domain can be
used for SSO or keeps another organization from listing it
(`domain_taken`). `POST …/sso/test` runs discovery on a given `issuer` (or
the saved one) and reports the provider's metadata, or `ok: false` with
`unreachable`, `bad_status`, `invalid_document`, `issuer_mismatch` or
`missing_endpoints`. Changes are audited as `sso.updated` / `sso.deleted`.

### APILens as an OpenID provider (`/oauth/*`)

Identity is also an OpenID Connect provider and OAuth 2.0 authorization
server, for MCP clients, agents and service accounts (ADR 0005). It is built
on `zitadel/oidc` (`internal/controlplane/identity/oidcprovider`) and is off unless
`identity.oidc_provider.enabled` (`APILENS_IDENTITY__OIDC_PROVIDER__ENABLED`)
is set. M2 ships the storage and the standard endpoints; M4 adds client
registration (CIMD/DCR), API scopes and token exchange (RFC 8693).

| Endpoint | |
|---|---|
| `GET /.well-known/openid-configuration` | discovery; `jwks_uri` is the existing `/.well-known/jwks.json` |
| `GET /oauth/authorize` | authorization code flow only (`response_type=code`); PKCE `S256` (required for public clients, `plain` refused) |
| `GET /oauth/authorize/callback?id=` | where the UI sends the browser back; issues the code |
| `POST /oauth/token` | `authorization_code`, `refresh_token` (rotating), `client_credentials`; `client_secret_basic` or `client_secret_post` |
| `GET /oauth/userinfo` | `sub`, plus `name`/`picture` (`profile`) and `email`/`email_verified` (`email`) |
| `POST /oauth/revoke`, `POST /oauth/introspect` | RFC 7009 / RFC 7662 |

**Sign-in reuses the UI.** Identity sets no cookies, so `/oauth/authorize`
stores the request (`oauth_auth_requests`, 10 minutes) and redirects to
`{public_ui_url}/auth/oidc?request_id=`. That Route Handler sends a
signed-out user through the normal sign-in (and back), then calls
`POST /api/v1/auth/oidc/requests/{id}/complete` with the user's session and
navigates to the returned callback URL. `GET /api/v1/auth/oidc/requests/{id}`
(public; the id is the capability) tells the UI the client, scopes, `prompt`
and `max_age`. With `prompt=none` and no session the UI ends the request with
`…/callback?id=…&error=login_required`. `auth_time` is the session's sign-in
time; when it is older than `max_age` (`prompt=login` is `max_age=0`)
`complete` answers `reauth_required` and the UI answers the client with
`login_required`.

**Tokens.** ID and access tokens are RS256 JWTs signed with the same active
key as session tokens; every access token has an `oauth_tokens` row (its
`jti`) that userinfo, refresh, revocation and introspection check.

| Grant | `sub` | `aud` | Accepted by the API |
|---|---|---|---|
| `client_credentials` | the client id (= `client_id`) | `apilens` | yes, as an `authn.KindClient` principal |
| `authorization_code` / `refresh_token` | the user id | the client id | no (only `/oauth/userinfo` until M4 defines delegated scopes) |

Refresh tokens (only with `offline_access` and a client registered for
`refresh_token`) are 32 random bytes, stored as SHA-256, rotate on every use
and keep the family's absolute lifetime (`identity.refresh_token_ttl`).
Authorization codes are single-use (redeeming deletes the request, even if
the client then fails authentication or PKCE) and live 2 minutes. Client
secrets are 32 random bytes, stored as SHA-256 and compared in constant
time.

**Clients** live in `oauth_clients` (`00011_oauth_provider.sql`). Until M4
adds dynamic registration an operator registers them:

```sh
apilens identity create-client -name="My app" \
  -redirect-uris=https://app.example.com/callback \
  -grant-types=authorization_code,refresh_token
apilens identity create-client -name="CI agent" -grant-types=client_credentials
apilens identity create-client -name="CLI" -public -native \
  -redirect-uris=http://127.0.0.1/callback
```

Each prints `client_id` and, for confidential clients, `client_secret`
(shown once). A public client has no secret, must use PKCE, and cannot use
`client_credentials`.

#### Running the OpenID conformance suite locally

The [OpenID conformance suite](https://gitlab.com/openid/conformance-suite)
runs as containers; test the **Basic OP** profile
(`oidcc-basic-certification-test-plan`) against a local stack:

1. Start APILens with the provider on and an HTTPS issuer the suite's
   containers can reach, e.g. behind a tunnel or Caddy with a local CA:
   `APILENS_IDENTITY__OIDC_PROVIDER__ENABLED=true`,
   `APILENS_IDENTITY__ISSUER=https://id.apilens.localhost`,
   `APILENS_IDENTITY__PUBLIC_UI_URL=https://app.apilens.localhost`. Keep the
   `log` email provider (or Mailpit) and sign in with an `@example.com`
   address.
2. Register the suite's client (two are needed for some tests):
   `apilens identity create-client -name=conformance -redirect-uris=https://localhost.emobix.co.uk:8443/test/a/apilens/callback -grant-types=authorization_code,refresh_token`
   (repeat with `-name=conformance-2`).
3. Start the suite: `git clone https://gitlab.com/openid/conformance-suite && cd conformance-suite && mvn clean package -DskipTests && docker compose up`,
   open `https://localhost.emobix.co.uk:8443`, create a plan
   *OpenID Connect Core: Basic Certification Profile Authorization server
   test*, server metadata *discovery*, client registration *static*, alias
   `apilens`, and paste the discovery URL and both clients' ids and secrets.
4. Run the plan; sign in through the APILens UI when a test opens it.

Known gaps of the skeleton: `prompt=login` and a too-old `max_age` answer
`login_required` instead of forcing a fresh sign-in, and there is no consent
screen (`prompt=consent` is ignored); both land with the M4 UI.

### Invitations

Admins and owners invite by email with a role (`admin`, `member`, `viewer`;
never `owner`). The invitation email links to `{public_ui_url}/invite/{token}`.
The control-plane `api` role manages them under `/api/v1/orgs/{slug}/invitations`
(owners and admins only): `POST` invites up to 50 addresses in one call and
answers one result per address (`invited`, `replaced` when a pending
invitation was swapped for a new one, `already_member`, `duplicate`,
`invalid_email` for an entry that is not an address: the rest still go); `GET`
lists pending ones (expired ones included, so they can be resent);
`POST …/{id}/resend` rotates the token and restarts the 7-day expiry, at most
once every 5 minutes (`rate_limited` with `retry_after`); `DELETE …/{id}`
revokes. Only the SHA-256 of a token is stored. Every email sent is audited
as `invitation.sent`; the email job is enqueued in the same transaction.
`GET /api/v1/auth/invitations/{token}` is public and shows the org, inviter,
masked email, role and expiry (`{org: {name, slug}, inviter_name,
email_masked, role, expires_at}`). A link that cannot be one APILens issued
(cut short, too long) answers `invite_malformed`, an unknown token
`invalid_token`. An invitation that can no longer be used says why, with an
`invitation` member (org, inviter, masked email, `at`; the inviter's email
for an expired or replaced one, to ask for a new link): `invite_accepted`
(with `accepted_by_you` and the role now when the optional session's user
accepted it and is still a member), `invite_revoked`, `invite_replaced` (a
resend rotated the link, kept in `invitation_replaced_tokens`, or the address
was invited again), `org_deleted` or `invite_expired`. With a session, a
pending one says whether it is for that user (`viewer`: `invitee`,
`unverified` or `other`), so the page can say so before Accept is clicked.
It is rate-limited per IP
(`identity.rate_limits.invitation_lookup_per_ip`, 60 / 15 min). Accepting
(`POST /api/v1/auth/invitations/{token}/accept`) needs a session whose
email equals the invited one (`invite_email_mismatch` otherwise) and is
verified (`invite_email_unverified`: verify it, then accept again),
marks the invitation accepted, creates the membership through the outbox and
audits `invitation.accepted`, in one transaction; a user who already belongs
to the org keeps their role (`already_member: true`, with `invited_role`
and `member_since`). The answer lists the project roles granted
(`projects`) and the ones skipped (`skipped_projects`, e.g. `member_limit`
when the project already has `access.max_direct_members_per_project` people
added directly: the user still joins the org). It is idempotent: accepting a
used invitation again answers the org with `joined: false` while the user is
still a member; once they left it answers `invite_accepted`.
Both live under `/api/v1/auth`, so the identity role serves them.

An invitation can also carry project roles (D4 in #753):
`POST …/invitations` takes `project_grants: [{project, role}]` (at most 20,
`admin`/`editor`/`viewer`), stored in `invitation_project_grants` and applied
to every invitation of the request. The inviter needs `manage_access` on each
project (SpiceDB); a project they cannot manage, one of another org or one
that does not exist answers `forbidden` and invites nobody. Lists answer
`project_grants` per invitation, the public lookup only the project names
and roles (`projects: [{name, role}]`), and the email names the project when
there is exactly one. Accepting creates the membership and a direct project
role for each grant in the same transaction (`membership.upserted` and
`project_member.upserted`; a higher direct role the user already has is
kept). Revoking or replacing an invitation deletes its grants.
`GET /api/v1/projects/{slug}/invitations` (`manage_access`) lists the pending
invitations that carry a role on the project.

## Tokens and sessions

### Access token

RS256 JWT, `identity.access_token_ttl` (15 min). Header `kid` names the
signing key; `GET /.well-known/jwks.json` serves the public keys (current and
recently retired, so rotation never breaks live tokens).

| Claim | Value |
|---|---|
| `iss` | `identity.issuer` |
| `sub` | user id |
| `aud` | `apilens` |
| `iat`, `exp` | issue time, issue time + `access_token_ttl` |
| `sid` | session id (the `sessions` row) |
| `amr` | how the session was authenticated: `email`, `google`, `passkey`, `totp`, `backup_code`, `sso`. The `github` value is retained for older sessions. |
| `auth_time` | when the user signed in to the session (OIDC Core `auth_time`, seconds): the session's `created_at`, unchanged by refreshes and moved to now by re-authentication |

Verifiers (`api`, `query`, later `mcp`) accept only RS256 and only keys from
JWKS, check `iss`, `aud` and `exp`, and consult the `sid` denylist.

### Sensitive operations (recent sign-in)

Some API operations need a sign-in less than
`identity.sensitive_action_max_age` (10 min) old, like GitHub's sudo mode
(D12 in #753): creating and rotating an API key, deleting and restoring a
project, renaming its slug, granting, changing and removing a project role,
and changing the default access; in identity, registering a passkey and
starting an email change.
`authz.RequireRecentAuth(api, maxAge)` (beside
`RequireProject` in `internal/controlplane/authz/require.go`) compares the access token's
`auth_time` with the clock and answers `reauth_required` (403) when the
sign-in is older, or when the token has no `auth_time` (issued before the
claim existed; the next refresh adds it). The project access writes call
`authz.RecentAuth` in the handler after the `manage_access` check, so a
caller without the permission gets `forbidden` before `reauth_required`. The user confirms who they are
again without signing out (re-authentication, below) and retries. API keys and OAuth clients are refused with
`forbidden`: these operations need a user session. Each such operation lists
`reauth_required` in the OpenAPI document. 2FA setup applies the same
10-minute rule inside identity, from the session row.

### Re-authentication (`/api/v1/auth/reauth`)

A signed-in user who hits `reauth_required` confirms who they are again
without signing out:

1. `POST /api/v1/auth/reauth/options` lists the methods the user has, strongest
   first: `passkey` (the answer carries WebAuthn options limited to their
   passkeys), `totp` when two-factor authentication is on, and `email` (a
   6-digit code to the account address) when it is off, since an emailed code
   alone would be weaker than signing in. `send_email_code: true` emails the
   code (`reauth_code` template, 15 minutes, 5 wrong guesses, 30 s resend
   cooldown, `email_start_per_email` limit). A user whose organization
   enforces SSO gets only `sso` and an `sso_url`: the SSO start with
   `reauth=true`, which asks the identity provider for `prompt=login` and
   `max_age=0`, requires a recent `auth_time` in the id_token and ends in a
   new session.
2. `POST /api/v1/auth/reauth/verify` checks the passkey assertion (it must be
   one of the user's own passkeys), the authenticator code or the emailed
   code. On success the live row of the session's family gets `created_at =
   now()` (refreshes inherit it) and the answer carries a new access token
   whose `auth_time` is now; the refresh token does not change. Verify is
   limited per user by `second_factor_per_user` (10 per 15 minutes, 429
   `rate_limited`), so repeated failures lock re-authentication out for a
   while. A method the user does not have answers `invalid_request`.

Success is audited as `session.reauthenticated` (`method`, `session_id`),
failures as `session.reauth_failed` (`method`, `reason`).

### Refresh token and session

A session is a `sessions` row with device metadata (user agent label, IP,
last active). Its refresh token is 32 random bytes, base64url; only the
SHA-256 is stored. Lifetime is `identity.refresh_token_ttl` (30 days) with
"Keep me signed in", otherwise `identity.refresh_token_ttl_short` (24 h).

- `POST /api/v1/auth/refresh` `{refresh_token}` rotates: it returns a new
  bundle and retires the old token. Replaying a retired token revokes the
  whole token family and audits `session.reuse_detected`.
- `POST /api/v1/auth/logout` revokes the session;
  `POST /api/v1/auth/logout-all` revokes all of the user's sessions.
  `DELETE /api/v1/users/me/sessions/{id}` signs out one session (idempotent,
  204) and `POST /api/v1/users/me/sessions/revoke-others` every session but
  the caller's (`{"revoked": n}`). Each audits `session.revoked`. All three,
  and logout-all, also forget the user's trusted browsers.
- Revoking a session pushes its `sid` into a Valkey denylist for one access
  token TTL, so its access token stops working within seconds (verifiers
  cache the denylist for 5 s and fall back to TTL-only if Valkey is down).
  Because the `sid` changes on every refresh, every row of the family whose
  access token may still be unexpired is denylisted, not only the live one
  (`authn.Denylist`, keys `authn:denied-sid:<sid>`). When Valkey is
  unreachable the verifier logs, at most once a minute, and accepts the
  token until it expires, as the API key verifier does; the revoking process
  itself still refuses the token at once.
- `web` refreshes server-side shortly before expiry and coalesces concurrent
  refreshes by token, so parallel requests never replay a rotated token.

### Lifetimes and limits

| Setting | Default |
|---|---|
| `identity.access_token_ttl` | `15m` |
| `identity.refresh_token_ttl` / `refresh_token_ttl_short` | `720h` / `24h` |
| `identity.email_code_ttl` / `email_code_max_attempts` | `15m` / `5` |
| `identity.dev_email_code` (`APILENS_IDENTITY__DEV_EMAIL_CODE`) | empty. **DEV ONLY.** Six digits that every sign-in email uses instead of a random code, so testers need no inbox. Issued through the normal path (stored hashed, 15 min expiry, single use, attempt and rate limits, email still sent). Refused at startup unless `public_ui_url` is on localhost or a loopback address, with no override: on any reachable server a known code lets anyone sign in as anyone. A WARN is logged at startup (never the code) |
| `identity.pre_auth_ttl` | `5m` |
| `identity.recovery_delay` | `24h` |
| `identity.sensitive_action_max_age` | `10m` |
| OAuth state / handoff code | 10 min / 60 s |
| Email start per email / per IP | 5 / 20 per 15 min |
| Code verify per email | 10 per 15 min |
| Refresh per IP | 60 per minute |
| Passkey and 2FA verify per user | 10 per 15 min |
| OAuth start per IP | 30 per 15 min |
| Passkey login options / verify per IP | 60 per 15 min each |
| Recovery request per email | 3 per hour |
| Recovery endpoints per IP | 20 per 15 min |

Rate limits are sliding windows in Valkey shared by every replica
(`identity.rate_limits.*`); they answer `429` with `Retry-After`.

## Account (`/api/v1/users/me`)

Served by the identity role and authenticated with the session scheme
(`internal/controlplane/identity/me.go`, `internal/controlplane/identity/account`).

- `GET` returns `id`, `email`, `email_verified`, `name`, `avatar_url`,
  `preferences`, `onboarding`, `created_at` and the current session's `amr`.
- `PATCH` accepts `name` (trimmed, at most 120 characters), `avatar_url` (an
  http(s) URL, or empty to clear it) and `preferences`, which is merged into
  the stored object; `preferences.home` is one of `endpoints`, `requests`,
  `exceptions`, and `preferences.last_project_slug` is a project slug (or
  empty to clear it) that `/users/me/context` returns as
  `last_project_slug`. `preferences.security_emails` (a boolean, on unless
  set to `false`) turns off the project change emails sent to project
  admins (`internal/controlplane/notify`: API key created, rotated or
  revoked, default access changed, project paused, resumed or restored);
  the deletion email is always sent. `preferences.timezone` is an IANA zone
  (`Asia/Kolkata`) checked against the zone database embedded in the binary,
  or empty to go back to UTC; the dashboard shows every time in it (#1046),
  and a stored zone the database no longer knows reads as unset.
  Unknown fields fail validation (`422`). Audited as
  `user.updated` with the changed field names, never their values.
- `PATCH /api/v1/users/me/onboarding` (`internal/controlplane/identity/onboarding.go`)
  saves onboarding progress: `step` replaces the stored step, `answers`
  (`org_slug`, `project_slug`; other keys fail validation) is merged key by key into
  the stored `answers`, and `completed: true` stamps `completed_at` once
  (`false` reopens onboarding). The merge is one `UPDATE`, so concurrent saves
  never drop each other's answers. It returns
  `{step, completed, completed_at, answers}`. The dashboard has one onboarding
  screen, Welcome (`/onboarding/welcome`): the stored step is `welcome` until
  it finishes onboarding (`done`, with `completed: true`); the dashboard
  saves no other step.
- `DELETE` soft-deletes the account: it is hidden at once (the email can sign
  up again), every session is revoked (reason `user_deleted`) and
  `delete_after` is set 30 days out, after which a purge job removes the row.
  It answers `owner_transfer_required` (409) while the user is the only owner
  of an organization. Audited as `user.deleted`.
- During the grace period, sign-in for the address must not create a new
  account silently: once the email code (or provider) has proven control of
  the address and no active account matches, sign-in calls
  `account.Service.PendingDeletion` and, on a hit, answers
  `identity.ErrAccountDeleting(delete_after)` (`account_deleting`, 409, with
  `delete_after` in the problem body). An address that signed up again since
  has an active account, which wins.
- `POST /api/v1/users/me/restore` (public) takes `{email, code}` with a fresh
  email code for the address and clears `deleted_at`/`delete_after`. It issues
  no session: the user signs in again afterwards. A wrong code, an address
  with nothing to restore, and an account past its grace period all answer
  `invalid_code`; it shares the `code_verify_per_email` rate limit. Audited as
  `user.restored`.
- The purge job (`identity.purge_deleted_users`, a River periodic job, hourly
  and on start, run by the identity role) hard-deletes users whose
  `delete_after` has passed, 500 per transaction. Their sessions, email
  tokens, OAuth identities, passkeys and TOTP rows cascade. Their personal
  audit events (no `org_id`) are deleted. Org and project events outlive
  them (`audit_events.user_id` is `ON DELETE SET NULL`) but are anonymised
  first: events about the user lose `user_id` and `metadata`, events they
  acted in lose `actor_user_id`, and both lose the IP and user agent;
  `actor_label` (the name at the time) keeps the history readable.

### Changing the email (`/api/v1/users/me/email`)

Implemented by `internal/controlplane/identity/email_change.go` and
`internal/controlplane/identity/emailchange`.

1. `POST /api/v1/users/me/email/change` `{new_email}` answers `202` with the
   pending address and `expires_at` after emailing a 6-digit `change_email`
   code (the `email_change` template) to the new address. An older pending
   change of the user stops working. It answers `invalid_request` when the
   address is already the user's, and `email_taken` (409) when another active
   account has it. This is the one place identity reveals that an address is
   in use, and only to a signed-in user changing their own email. It needs a
   recent sign-in (`reauth_required` otherwise), so a stolen session cannot
   move the account, and is limited per user (`email_change_per_user`) and per
   new address (`email_start_per_email`), so it cannot bomb an address.
2. `POST /api/v1/users/me/email/confirm` `{code}` checks the code against the
   user's pending change (`invalid_code`, `code_expired`,
   `too_many_attempts` as for sign-in codes), limited per user
   (`email_change_per_user`) and per pending address (`code_verify_per_email`,
   the same bucket as sign-in code checks). On success it sets the new
   email (verified), signs out every session except the current one (reason
   `email_changed`), retires outstanding sign-in emails to the old address,
   sends a `security_change` alert (`email_changed`) to the old address and
   audits `email.changed`. It returns the updated user like `GET`. It answers
   `email_taken` if the address was taken since the code was sent.

## Project roles and default access

Who can do what on one project ([ADR 0009](../adr/0009-project-access.md),
D1 to D4 in #753). Postgres holds the source of truth; SpiceDB holds the
relationships (outbox topics below); the role and permission tables are in
[`authz/README.md`](../../authz/README.md).

- **Roles.** A project has three roles: Admin, Editor, Viewer
  (`project#admin|editor|viewer`). Org owners and org admins are Admin on
  every project. Direct grants live in `project_members` (one row per
  person and project, migration 00032) and go only to members of the
  project's organization (`not_org_member` otherwise); a project holds at
  most `access.max_direct_members_per_project` (500) of them
  (`member_limit_reached`). Leaving or being removed from the organization
  deletes the person's grants on its projects in the same transaction.
- **Default access.** `projects.default_access` says what org members get
  without a direct grant: `org_role` (the default: org members are Editor,
  org viewers Viewer), `viewer` (both are Viewer) or `none` (restricted:
  only org owners and admins and people added directly). It is written to
  SpiceDB as the `default_editor` / `default_viewer` relations.
- **Highest grant wins.** The effective role is the highest of the
  organization role, the default access and a direct grant.
  `GET /api/v1/projects/{slug}/access` (`project#view`) lists everyone who
  can view the project with the effective role and each source of it
  (`org_role`, `default`, `direct`); on a restricted project org members
  without a grant are not listed. The user context and project responses
  carry the caller's effective role (`admin` ⇔ `manage_access`, `editor` ⇔
  `edit`, `viewer` ⇔ `view`).
- **Changing access.** `PUT /api/v1/projects/{slug}/members/{user_id}`
  `{role}` grants or changes a direct role (`project_member.upserted`;
  audited `project_member.added` or `project_member.role_changed`),
  `DELETE` the same path removes it (`project_member.deleted`;
  `project_member.removed`; anyone may remove their own grant), and
  `PATCH /api/v1/projects/{slug}/access` `{default_access, dry_run?}` changes
  the default (`project.access_changed`, audited and emailed to the project
  admins); the answer's `lose_access` counts who loses access, so the UI can
  confirm with `dry_run=true` first. All three need `project#manage_access`
  and a recent sign-in (`reauth_required`), and write the outbox row in the
  same transaction (`internal/controlplane/api/access.go`,
  `internal/controlplane/access`).
- **Invitations** can carry project roles that apply on accept (see
  [Invitations](#invitations)); `GET /api/v1/projects/{slug}/invitations`
  lists the pending ones for a project.

## Authorization: outbox and SpiceDB sync

Postgres is the source of truth for organizations, memberships and projects;
SpiceDB holds the derived relationships that permission checks read
([ADR 0006](../adr/0006-authorization-spicedb.md), schema in
[`authz/`](../../authz/README.md)).

1. **Write.** Every membership-affecting write calls
   `outbox.Emit(tx, topic, aggregate_id, payload)` in the same Postgres
   transaction as the change, so the outbox row commits or rolls back with it.
2. **Relay.** A River periodic job (every 2 s, and woken by `NOTIFY outbox`)
   reads pending rows in `id` order (`FOR UPDATE SKIP LOCKED`, 500 at a time),
   translates each topic into SpiceDB `WriteRelationships` with idempotent
   `TOUCH`/`DELETE` updates, stores the returned ZedToken for the org in
   Valkey and marks the row `processed_at`. A crash between the write and the
   mark re-applies the row safely. `apilens_outbox_lag_seconds` tracks lag.
3. **Reconcile.** An hourly River job (`authz.reconcile`, run by the
   `identity` role, which the M4 `worker` role will take over) repairs drift:
   relationships lost or left behind by a manual edit, a restored backup or a
   relay bug. It reads every membership of an active organization, every
   active project of an active organization (with its `default_access`) and
   every `project_members` row of such a project from Postgres, reads the
   relationships it owns from SpiceDB (`organization#{owner,admin,member,viewer}`,
   `project#org`, `project#{admin,editor,viewer}` and the default relations
   `project#default_editor|default_viewer`), `TOUCH`es what is missing and
   `DELETE`s what Postgres has no source for, and counts each
   repair in `apilens_authz_drift_total{kind="missing"|"extra"}`. It holds the
   relay's advisory lock for the whole run, so the relay cannot apply a row in
   between and have it undone by a stale snapshot; rows committed during the
   run are relayed after it. Operators can run it at once with
   `apilens authz reconcile` (`-dry-run` only reports), which prints
   `{"missing":n,"extra":n,"dry_run":false}`. `apilens migrate` runs it
   once right after writing the schema, so an upgrade that adds
   relationships (the default relations of existing projects, #768) is one
   step; see `authz/README.md` for the upgrade order.
4. **Read.** Checks go through `internal/controlplane/authz.Client` with
   `at_least_as_fresh` the org's last ZedToken, so a user sees their own
   writes immediately. When SpiceDB cannot answer, the check **fails closed**
   (`503`, never an allow).

| Topic | `aggregate_id` | Payload | Relationships |
|---|---|---|---|
| `org.created` | org id | `{org_id, owner_user_id}` | `TOUCH organization:{org}#owner@user:{owner}` |
| `org.deleted` | org id | `{org_id}` | `DELETE` every relationship of `organization:{org}` |
| `membership.upserted` | org id | `{org_id, user_id, role}` | `DELETE` the user's other org roles, `TOUCH organization:{org}#{role}@user:{user}` |
| `membership.deleted` | org id | `{org_id, user_id}` | `DELETE organization:{org}#{owner,admin,member,viewer}@user:{user}` |
| `project.created` | project id | `{project_id, org_id}` | `TOUCH project:{project}#org@organization:{org}`, and the `org_role` default access: `TOUCH …#default_editor@organization:{org}#member`, `TOUCH …#default_viewer@organization:{org}#viewer` |
| `project.deleted` | project id | `{project_id}` | `DELETE` every relationship of `project:{project}`. The project is scheduled for purge (`purge_after`); Postgres keeps its default access and `project_members` rows so a restore can write them back. Nobody, org owners and admins included, holds a permission on a deleted project: listing and restoring deleted projects need `manage` on the organization |
| `project.moved` | project id | `{project_id, from_org_id, to_org_id}` | `DELETE …#org@organization:{from}`, `TOUCH …#org@organization:{to}`; across orgs the `org_role` default relations move the same way |
| `project_member.upserted` | project id | `{project_id, org_id, user_id, role}` (`admin`, `editor`, `viewer`) | `DELETE` the user's other project roles and `TOUCH project:{project}#{role}@user:{user}` in one write, so a role change never leaves two roles |
| `project_member.deleted` | project id | `{project_id, org_id, user_id}` | `DELETE project:{project}#{admin,editor,viewer}@user:{user}`. Leaving an organization (`membership.deleted`) deletes the person's `project_members` rows on its projects in the same transaction and emits one of these per removed grant |
| `project.access_changed` | project id | `{project_id, org_id, default_access}` (`org_role`, `viewer`, `none`) | `TOUCH` the relations of the new default and `DELETE` the rest of `…#default_editor@organization:{org}#member`, `…#default_viewer@organization:{org}#member`, `…#default_viewer@organization:{org}#viewer`. `org_role`: editor from member, viewer from viewer; `viewer`: both viewer relations; `none`: none of them |
| `project.restored` | project id | `{project_id, org_id, default_access, members: [{user_id, role}]}` | A deleted project restored before its purge: `TOUCH project:{project}#org@organization:{org}`, the relations of `default_access` (as `project.access_changed`) and `TOUCH project:{project}#{role}@user:{user}` per direct grant, all read from Postgres at restore time |

M2 shipped the organization, membership and project topics; M4 added
`project_member.upserted`, `project_member.deleted` and
`project.access_changed` (#767) and `project.restored` (#795). The purge job
(#796) emits `project.deleted` once more when it removes a project, so any
relationship written since the delete is dropped too
([`project-lifecycle.md`](project-lifecycle.md)).

The topics and payloads above are the contract the outbox helper (#277) and
the relay (#291) implement. The helper is
[`internal/controlplane/outbox`](../../internal/controlplane/outbox/outbox.go):
`outbox.Emit(ctx, tx, topic, aggregateID, payload)` takes a typed topic
constant and the matching payload struct (`OrgCreatedPayload`,
`MembershipUpsertedPayload`, …), refuses a payload of another topic or an
`aggregate_id` that is not the payload's org or project id, stores the payload
as JSON in `outbox.payload` (UUIDs as strings, keys exactly as in the table)
and sends `NOTIFY outbox`, which Postgres delivers only when the transaction
commits. Payloads carry ids and roles only, never emails or secrets. Topics are stable
once shipped; a new shape gets a new topic.

## Capabilities vocabulary

`GET /api/v1/users/me/context` (api role, `internal/controlplane/api/context.go`,
`internal/controlplane/usercontext`) returns in one call what the app shell
needs: `user` (the `/users/me` body), `orgs` (each with the user's `role` and
the projects they can view, each with its environments and the user's
effective project `role`), `last_project_slug` (the preference,
or null when the user can no longer see that project), `onboarding`
(`{step, completed}` read from the stored onboarding object, `step` being
`welcome` or `done`) and
`capabilities`. It is four indexed queries in one read-only snapshot plus one
SpiceDB `CheckBulkPermissions` call whatever the number of organizations and
projects (under 50 ms for 10 × 10, asserted by an integration test).
A project the user cannot view (`project#view`, e.g. a restricted project
without a grant) is left out of `orgs` and `capabilities`; the effective
role is read from the same answers (`access.manage` → admin,
`project.update` → editor, `project.read` → viewer), so neither costs an
extra SpiceDB call.

The UI never derives permissions from a role. `GET /api/v1/users/me/context`
returns, per project, the list of **actions** the user may perform, in the
order of the table below. They are computed with one SpiceDB
`CheckBulkPermissions` call per context read, whatever the number of
projects: every distinct (permission, resource) pair is asked once, the
project permissions per project and the organization permissions once per
organization (`usercontext.Vocabulary`). A user with no projects causes no
SpiceDB call. Capabilities are never partial: when SpiceDB cannot answer the
call fails with 503 `authz_unavailable` (fail closed). The UI gates buttons on
them (`apps/ui/src/lib/capabilities.ts` mirrors the vocabulary). The server
still checks every request with `authz.Require`; capabilities only decide what
the UI shows.

```json
"capabilities": {
  "checkout-api": ["project.read", "project.update", "api_keys.create", "api_keys.revoke"]
}
```

| Action | SpiceDB permission | Gates |
|---|---|---|
| `project.read` | `project#view` | seeing the project and its telemetry |
| `project.update` | `project#edit` | project settings, environments |
| `project.delete` | `project#delete` | the project's danger zone |
| `api_keys.create` | `project#manage_keys` | creating ingest and read keys |
| `api_keys.revoke` | `project#manage_keys` | revoking keys |
| `capture.manage` | `project#manage_capture` | editing an app's remote capture policy |
| `alerts.manage` | `project#manage_alerts` | creating, changing and deleting alert rules and notification channels, sending test notifications |
| `incidents.respond` | `project#respond_incidents` | acknowledging, resolving, reopening, assigning and commenting on incidents; resolving and ignoring issues |
| `access.manage` | `project#manage_access` | granting, changing and removing project roles and changing the default access on Access › Members |
| `audit.read` | `project#view_audit` | the project's activity log (Access › Activity) |
| `members.invite` | `organization#invite` | the invite dialog and Invitations page |
| `members.remove` | `organization#manage_members` | role changes and removal on Members |
| `billing.manage` | `organization#manage_billing` | billing (SaaS) |

Which roles hold each permission is the table in
[`authz/README.md`](../../authz/README.md), asserted by
`authz/schema.validation.yaml`. Actions are stable once shipped; add new ones
here, in `usercontext.Vocabulary`, in `capabilities.ts` and in the schema in
the same change.

## Errors

Every identity endpoint fails with an [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)
problem served as `application/problem+json`. On top of Huma's standard
members (`title`, `status`, `detail`) each problem carries `code`, and some
carry more extension members:

| Member | Type | Meaning |
|---|---|---|
| `code` | string | Stable, machine-readable error code from the catalogue below. |
| `retry_after` | integer | Seconds to wait before retrying. Only on rate limits and lockouts; mirrored in the `Retry-After` header. |
| `suggestions` | string[] | Up to three free alternative slugs. Only on `slug_taken`. |

```json
{
  "title": "Rate limited",
  "status": 429,
  "detail": "Too many requests. Try again later.",
  "code": "rate_limited",
  "retry_after": 30
}
```

Rules:

- **The UI maps `code` to copy.** `title` and `detail` are for logs and API
  users and may change; `code` never changes once shipped. Tests assert on
  `code`, never on the message.
- **No enumeration.** No code, status or message reveals whether an email
  address, user or organization exists. Requesting a sign-in code always
  succeeds (`202`) whether or not the address has an account; verifying a code
  for an unknown address answers `invalid_code`, exactly like a wrong code.
  Identity never answers `404` for an account lookup.
- **Static copy.** Handlers build problems with `identity.Err(code)` or
  `identity.ErrRetryAfter(code, wait)` (`internal/controlplane/identity/errors.go`). The
  title and detail come from the catalogue, so a handler cannot echo request
  data (such as an email address) into an error. An unknown code collapses to
  `internal_error`.
- Request-schema validation failures are Huma's own `422` problems and carry
  no `code`; the UI shows its generic form error for them.
- **Documented in the spec.** Identity and control-plane operations register
  through `identity.Operation(api, op, codes...)`
  (`internal/controlplane/identity/openapi.go`). It requires an `OperationID`, `Summary`
  and a tag (`Auth`, `Users`, `Organizations` or `Projects`, declared with
  descriptions in `server.NewAPIConfig`), and adds one
  `application/problem+json` response per status with the `Problem` schema
  and an `x-apilens-codes` list of the codes it can carry. Regenerate the
  committed spec with `task gen:openapi`.

## Error catalogue

| Code | HTTP status | UI copy |
|---|---|---|
| `invalid_request` | 400 Bad Request | Something about this request isn't right. Please try again. |
| `invalid_code` | 400 Bad Request | That code isn't right. Check it and try again. |
| `code_expired` | 400 Bad Request | That code has expired. We'll send you a new one. |
| `code_used` | 400 Bad Request | That code was already used: an emailed code spent by its link or replaced by a newer email (use the newest email), or an authenticator code that already signed in (wait for the next one). |
| `backup_code_used` | 400 Bad Request | That code was already used. Each code works once. |
| `too_many_attempts` | 429 Too Many Requests | Too many incorrect attempts. Request a new code. |
| `resend_cooldown` | 429 Too Many Requests | We just sent you a code. You can ask for another in {retry_after} seconds. |
| `rate_limited` | 429 Too Many Requests | Too many requests. Try again in {retry_after} seconds. |
| `unauthenticated` | 401 Unauthorized | Sign in to continue. |
| `invalid_token` | 401 Unauthorized | This link is invalid or has already been used. |
| `session_expired` | 401 Unauthorized | Your session has expired. Sign in again. |
| `two_factor_required` | 401 Unauthorized (sign-in step); 403 Forbidden when an organization's requirement refuses the request | Enter the code from your authenticator app or use a passkey; or: your organization requires two-factor authentication, set it up first. |
| `invalid_totp` | 401 Unauthorized | That authentication code isn't right. |
| `passkey_unknown` | 401 Unauthorized | This passkey isn't registered with APILens. Sign in another way. |
| `passkey_failed` | 401 Unauthorized | We couldn't verify your passkey. Try again. |
| `passkey_account_mismatch` | 409 Conflict | Sign in as {email}? You typed another address, but the passkey you picked is for {email}. |
| `passkey_already_registered` | 409 Conflict | This passkey is already registered. Use another authenticator. |
| `passkey_gone` | 410 Gone | This passkey was already removed. Refresh the page. |
| `oauth_state_mismatch` | 400 Bad Request | Sign-in couldn't be completed. Start again. |
| `browser_mismatch` | 403 Forbidden | Open this link in the browser where you started signing in. |
| `oauth_email_unverified` | 403 Forbidden | Your account with this provider has no verified email. Verify it there, or sign in with email. |
| `oauth_identity_gone` | 410 Gone | This account was already disconnected. Refresh the page. |
| `invite_expired` | 410 Gone | This invitation has expired. Ask for a new one. |
| `invite_email_mismatch` | 403 Forbidden | This invitation was sent to a different email address. Sign in with that address. |
| `invite_email_unverified` | 403 Forbidden | Confirm your address: verify it with a code, then join. |
| `invite_malformed` | 400 Bad Request | This link is incomplete. Open the invitation email again and click the button, or copy the whole link. |
| `invite_accepted` | 410 Gone | This invitation was already used (`invitation.accepted_by_you`: you joined with it). |
| `invite_revoked` | 410 Gone | This invitation was withdrawn. Ask an admin for a new one. |
| `invite_replaced` | 410 Gone | There's a newer invitation. Use the newest email from APILens. |
| `org_deleted` | 410 Gone | This organization no longer exists. |
| `invitation_not_pending` | 409 Conflict | This invitation was already accepted, revoked or has expired. |
| `owner_transfer_required` | 409 Conflict | You're the only owner of an organization. Transfer ownership or delete it before deleting your account. |
| `already_enabled` | 409 Conflict | Two-factor authentication is already on. |
| `pending_replaced` | 409 Conflict | Setup was started again in another tab, so this QR code no longer works. |
| `not_enabled` | 409 Conflict | Two-factor authentication is off. |
| `reauth_required` | 403 Forbidden | For your security, sign in again to continue. |
| `email_taken` | 409 Conflict | Another account already uses this email address. |
| `account_exists` | 409 Conflict | You already have an account. Sign in instead. (No longer answered by email start since #1278 L8; kept for clients that handle it.) |
| `account_deleting` | 409 Conflict | This account is scheduled for deletion on {delete_after}. Restore it to keep using it. |
| `slug_taken` | 409 Conflict | That URL is taken. Try one of the suggestions. |
| `recovery_not_ready` | 409 Conflict | Account recovery is still in its waiting period. Try again in {retry_after} seconds, or cancel it if you didn't ask for it. |
| `slug_immutable` | 409 Conflict | This URL can't be changed yet. |
| `domain_not_allowed` | 400 Bad Request | Public email domains like gmail.com can't be added. Use your company's domain. |
| `domain_not_verified` | 422 Unprocessable Entity | A domain can only be added by a member whose own verified email is at it. |
| `domain_taken` | 409 Conflict | Another organization has already verified this domain. |
| `domain_not_owned` | 422 Unprocessable Entity | Verify the domain with a DNS TXT record in Organization settings before using it for single sign-on. |
| `domain_txt_not_found` | 422 Unprocessable Entity | The domain has no TXT record with this organization's verification value yet. DNS changes can take a while to show up. |
| `domain_in_use` | 409 Conflict | Single sign-on uses this domain. Remove it from the connection first. |
| `last_owner` | 409 Conflict | An organization needs at least one owner. Make someone else an owner first. |
| `member_gone` | 410 Gone | This person is no longer a member. Refresh the page. |
| `api_key_gone` | 410 Gone | This API key no longer exists. Refresh the page. |
| `key_limit_reached` | 409 Conflict | This project has the most active API keys it can have. Revoke one you no longer use, then try again. |
| `key_not_active` | 409 Conflict | This API key is revoked, expired or already rotated, so it can't be rotated. Refresh the page. |
| `not_org_member` | 409 Conflict | Only members of this organization can be added to the project. Invite them to the organization first. |
| `member_limit_reached` | 409 Conflict | This project has the most people added directly it can have. Remove someone, or give everyone access through the default access. |
| `environment_in_use` | 409 Conflict | This environment has data, or an API key or health check uses it, so it can't be deleted. Hide it instead. |
| `confirmation_mismatch` | 422 Unprocessable Entity | That doesn't match. Type the project's slug exactly as shown to confirm. |
| `sso_required` | 403 Forbidden | Your organization requires single sign-on. Sign in through your company's identity provider. |
| `sso_not_configured` | 409 Conflict | Single sign-on isn't set up for this organization yet. |
| `sso_untested` | 409 Conflict | Sign in through single sign-on at least once before you enforce it, so nobody gets locked out. |
| `sso_domain_taken` | 409 Conflict | Another organization already requires single sign-on for this domain. |
| `sso_account_not_linked` | 403 Forbidden | The account with this email isn't a member of this organization, so single sign-on can't open it. Sign in another way, then ask an owner to invite you. |
| `forbidden` | 403 Forbidden | You don't have permission to do that. |
| `not_found` | 404 Not Found | We couldn't find that, or you don't have access to it. |
| `authz_unavailable` | 503 Service Unavailable | We couldn't check your permissions. Try again in {retry_after} seconds. |
| `internal_error` | 500 Internal Server Error | Something went wrong on our side. Please try again. |

`internal/controlplane/identity/errors_test.go` checks that this table lists every code
with its status.

### Sign-in notices

Flows that end on `/sign-in` say why in the query: `?reason=` for an expected
landing, `?error=` for a sign-in that failed (OAuth callback, SSO
enforcement). The page shows one dismissible notice above the form
(`role="status"`). The value only selects one of these fixed sentences, never
shown itself. An unknown `?error=` shows *Sign-in didn't complete. Try again.*;
an unknown `?reason=` shows nothing. The copy lives in
`apps/ui/src/lib/sign-in-notice.ts`.

| Query | Sent by | Notice |
|---|---|---|
| `?reason=signed_out` | `POST /api/auth/logout` | You're signed out. Sign in again whenever you're ready. |
| `?reason=session_expired` | `web` when a refresh fails | Your session expired. Sign in again to pick up where you left off. |
| `?reason=account_deleted` | Account settings, after `DELETE /api/v1/users/me` | Your account is scheduled for deletion and you're signed out everywhere. It's removed for good in 30 days. |
| `?reason=2fa_locked` | Two-factor step after the fifth wrong code (`too_many_attempts`) | Too many wrong two-factor codes. Sign in again to start over. |
| `?reason=2fa_expired` | Two-factor step when the pending sign-in is gone (`invalid_token`, `2fa_session_expired`) | Your two-factor step timed out. Sign in again to continue. |
| `?error=oauth_email_unverified` | SSO and Google callbacks | That provider account has no verified email. Verify it with the provider, or sign in with an email code. |
| `?error=account_deleting` | Sign-in to an account in its deletion grace period | This account is scheduled for deletion, so it can't sign in. Contact support to restore it. |
| `?error=oauth_denied` | Google callback, consent declined | Google sign-in was cancelled. Try again, or use another way to sign in. |
| `?error=sso_required` | Email or Google sign-in on an SSO-enforced domain | Your organization requires single sign-on. Sign in through your company's identity provider. |
| `?error=sso_account_not_linked` | SSO callback for an existing account outside the organization | Your account isn't part of this organization yet. Sign in another way, then ask an owner to invite you. |
