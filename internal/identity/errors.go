package identity

import (
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// ErrCode is the stable, machine-readable identifier of an identity failure.
// It is sent as the `code` extension member of an RFC 9457 problem. The UI
// maps it to copy, so a code never changes once shipped; the human-readable
// title and detail may.
//
// Codes are deliberately coarse: none of them reveals whether an email
// address, user or organization exists. "No such account" and "wrong code"
// both answer invalid_code, and the magic-link request always succeeds.
type ErrCode string

// The identity error catalogue. docs/architecture/identity.md documents each
// code's HTTP status and UI copy; keep the two in lock-step (a test checks).
const (
	// CodeInvalidRequest: the request is well formed JSON but semantically
	// unusable (missing redirect, unsupported flow). Schema validation
	// failures are Huma's own 422 problems and carry no code.
	CodeInvalidRequest ErrCode = "invalid_request"
	// CodeInvalidCode: the one-time email code or magic link is wrong, or no
	// account matches. Also returned for an unknown email, by design.
	CodeInvalidCode ErrCode = "invalid_code"
	// CodeCodeExpired: the submitted one-time code matched but has expired.
	CodeCodeExpired ErrCode = "code_expired"
	// CodeCodeUsed: the code was right once but is spent: an emailed code
	// used by its magic link or code, or superseded by a newer email; or an
	// authenticator code that already signed in within its 30-second window.
	CodeCodeUsed ErrCode = "code_used"
	// CodeBackupCodeUsed: the backup code is the user's but was already
	// spent; each one works once.
	CodeBackupCodeUsed ErrCode = "backup_code_used"
	// CodeTooManyAttempts: too many wrong guesses for one challenge; the
	// challenge is burned and a new code must be requested.
	CodeTooManyAttempts ErrCode = "too_many_attempts"
	// CodeResendCooldown: a sign-in email went to the address moments ago, so
	// no new one was sent; retry_after says when one can be. The email
	// already sent still works.
	CodeResendCooldown ErrCode = "resend_cooldown"
	// CodeRateLimited: the caller (IP or email bucket) exceeded a rate limit.
	CodeRateLimited ErrCode = "rate_limited"
	// CodeUnauthenticated: no session or bearer token was presented.
	CodeUnauthenticated ErrCode = "unauthenticated"
	// CodeInvalidToken: a bearer, refresh, verification or invite token is
	// malformed, revoked, reused or unknown.
	CodeInvalidToken ErrCode = "invalid_token"
	// CodeSessionExpired: the session existed but has expired or was ended.
	CodeSessionExpired ErrCode = "session_expired"
	// CodeTwoFactorRequired: the first factor succeeded; a TOTP or passkey
	// step is needed before a session is issued.
	CodeTwoFactorRequired ErrCode = "two_factor_required"
	// CodeInvalidTOTP: the TOTP or recovery code is wrong.
	CodeInvalidTOTP ErrCode = "invalid_totp"
	// CodePasskeyUnknown: the WebAuthn assertion names a credential that is
	// not registered (or was removed).
	CodePasskeyUnknown ErrCode = "passkey_unknown"
	// CodePasskeyFailed: the WebAuthn ceremony failed verification
	// (challenge, origin, signature or counter).
	CodePasskeyFailed ErrCode = "passkey_failed"
	// CodePasskeyAccountMismatch: the passkey verified but belongs to another
	// account than the address typed on the sign-in page. No session yet:
	// the problem carries a short-lived `pending_token` and the passkey's
	// account `email`; POST /api/v1/auth/passkeys/login/confirm with the
	// token signs that account in. Only the passkey's holder gets here, so
	// the address reveals nothing to a stranger.
	CodePasskeyAccountMismatch ErrCode = "passkey_account_mismatch"
	// CodePasskeyExists: the passkey being registered is already registered
	// (to this or another account).
	CodePasskeyExists ErrCode = "passkey_already_registered"
	// CodePasskeyGone: the signed-in user has no passkey with that id (it
	// was removed, or never belonged to them).
	CodePasskeyGone ErrCode = "passkey_gone"
	// CodeOAuthStateMismatch: the OAuth/OIDC callback state or PKCE verifier
	// does not match the login attempt.
	CodeOAuthStateMismatch ErrCode = "oauth_state_mismatch"
	// CodeOAuthEmailUnverified: the external provider did not assert a
	// verified email, so it cannot be linked to an account.
	CodeOAuthEmailUnverified ErrCode = "oauth_email_unverified"
	// CodeInviteExpired: the invitation was valid but has expired or was
	// revoked.
	CodeInviteExpired ErrCode = "invite_expired"
	// CodeInviteEmailMismatch: the signed-in user's email differs from the
	// address the invitation was sent to.
	CodeInviteEmailMismatch ErrCode = "invite_email_mismatch"
	// CodeInviteEmailUnverified: the signed-in user's email is the invited
	// address but is not verified yet; verify it, then accept.
	CodeInviteEmailUnverified ErrCode = "invite_email_unverified"
	// CodeInviteMalformed: the invitation link's token is cut short or
	// otherwise not one APILens could have issued (lookup and accept).
	CodeInviteMalformed ErrCode = "invite_malformed"
	// CodeInviteAccepted: the invitation was already accepted. The problem's
	// `invitation` says when and, with `accepted_by_you`, whether the
	// signed-in user accepted it.
	CodeInviteAccepted ErrCode = "invite_accepted"
	// CodeInviteRevoked: an owner or admin of the organization withdrew the
	// invitation.
	CodeInviteRevoked ErrCode = "invite_revoked"
	// CodeInviteReplaced: a newer invitation to the same address replaced
	// this one (a resend rotated the link, or the address was invited
	// again).
	CodeInviteReplaced ErrCode = "invite_replaced"
	// CodeOrgDeleted: the organization the invitation is to was deleted.
	CodeOrgDeleted ErrCode = "org_deleted"
	// CodeInvitationNotPending: the signed-in user's own invitation was
	// already accepted, was revoked or has expired.
	CodeInvitationNotPending ErrCode = "invitation_not_pending"
	// CodeOwnerTransferRequired: the user is the only owner of an
	// organization and must transfer ownership before deleting the account.
	CodeOwnerTransferRequired ErrCode = "owner_transfer_required"
	// CodeAlreadyEnabled: two-factor authentication is already on; turn it
	// off before enabling it again.
	CodeAlreadyEnabled ErrCode = "already_enabled"
	// CodeNotEnabled: two-factor authentication is off, so there is nothing
	// to disable and no backup codes to regenerate.
	CodeNotEnabled ErrCode = "not_enabled"
	// CodeReauthRequired: the action needs a recent sign-in and the session
	// signed in too long ago; sign in again, then retry.
	CodeReauthRequired ErrCode = "reauth_required"
	// CodeEmailTaken: another account uses the address. Only answered to a
	// signed-in user changing their own email, never on sign-in or sign-up.
	CodeEmailTaken ErrCode = "email_taken"
	// CodeAccountExists: sign up (email start with intent signup) for an
	// address that already has an account; no code is sent and the UI offers
	// sign in with the address kept (decision D1). It reveals that the
	// account exists, so it sits behind the same rate limits as email start.
	CodeAccountExists ErrCode = "account_exists"
	// CodeAccountDeleting: the sign-in matched an account that was deleted
	// and is waiting out its grace period. The problem carries
	// `delete_after`; POST /api/v1/users/me/restore with a fresh email code
	// restores it. Only sent after the caller proved control of the address,
	// so it reveals nothing to a stranger.
	CodeAccountDeleting ErrCode = "account_deleting"
	// CodeSlugTaken: the organization or project slug is reserved or used by
	// another active one. The problem carries up to three free
	// `suggestions`.
	CodeSlugTaken ErrCode = "slug_taken"
	// CodeRecoveryNotReady: the account recovery request is still in its
	// cooling-off period (identity.recovery_delay); retry_after says how long
	// is left. It can still be cancelled.
	CodeRecoveryNotReady ErrCode = "recovery_not_ready"
	// CodeSlugImmutable: the update asks for a different organization or
	// project slug; slugs cannot be changed yet.
	CodeSlugImmutable ErrCode = "slug_immutable"
	// CodeDomainNotAllowed: an allowed domain is a public email provider
	// (gmail.com, outlook.com, …) that anyone can hold an address at.
	CodeDomainNotAllowed ErrCode = "domain_not_allowed"

	// CodeDomainNotVerified: a domain was added that the acting user's own
	// verified email is not at.
	CodeDomainNotVerified ErrCode = "domain_not_verified"

	// CodeDomainTaken: another organization already allows joining with
	// this domain.
	CodeDomainTaken ErrCode = "domain_taken"
	// CodeLastOwner: the change would leave the organization without an
	// owner; make someone else an owner first.
	CodeLastOwner ErrCode = "last_owner"
	// CodeMemberGone: the user is not a member of the organization (they
	// left or were removed). Only answered to members of the organization.
	CodeMemberGone ErrCode = "member_gone"
	// CodeSSORequired: the email's domain belongs to an organization that
	// enforces single sign-on, so email and social sign-in are refused. The
	// problem carries `start_url`; a browser callback redirects with
	// ?error=sso_required instead.
	CodeSSORequired ErrCode = "sso_required"
	// CodeSSONotConfigured: the organization has no single sign-on
	// connection.
	CodeSSONotConfigured ErrCode = "sso_not_configured"
	// CodeSSOUntested: turning SSO enforcement on needs the caller to have
	// signed in through the organization's connection at least once.
	CodeSSOUntested ErrCode = "sso_untested"
	// CodeSSODomainTaken: another organization already enforces single
	// sign-on for one of the domains.
	CodeSSODomainTaken ErrCode = "sso_domain_taken"
	// CodeGitHubAppNotCreated: the install has not created its GitHub App;
	// an instance admin creates it first.
	CodeGitHubAppNotCreated ErrCode = "github_app_not_created"
	// CodeGitHubAppExists: the install already has a GitHub App.
	CodeGitHubAppExists ErrCode = "github_app_exists"
	// CodeInvalidState: the state GitHub sent back is not one this install
	// issued to the caller, or it expired; start again.
	CodeInvalidState ErrCode = "invalid_state"
	// CodeInstallationNotFound: GitHub knows no such installation of the
	// install's GitHub App, or the connecting admin's GitHub user cannot
	// access it.
	CodeInstallationNotFound ErrCode = "installation_not_found"
	// CodeInstallationTaken: another organization already connected the
	// installation.
	CodeInstallationTaken ErrCode = "installation_taken"
	// CodeRepositoryConnectionNotFound: the organization has no Repository
	// connection.
	CodeRepositoryConnectionNotFound ErrCode = "repository_connection_not_found"
	// CodeRepositoryConnectionBroken: GitHub or GitLab no longer honours the
	// organization's connection; connect again.
	CodeRepositoryConnectionBroken ErrCode = "repository_connection_broken"
	// CodeRepositoryNotConnected: the repository is not among the ones the
	// organization's connection grants.
	CodeRepositoryNotConnected ErrCode = "repository_not_connected"
	// CodeGitHubUnavailable: GitHub could not be reached or refused the
	// request (including a rate limit).
	CodeGitHubUnavailable ErrCode = "github_unavailable"
	// CodeGitLabUnavailable: GitLab could not be reached or refused the
	// request (including a rate limit).
	CodeGitLabUnavailable ErrCode = "gitlab_unavailable"
	// CodeAPIKeyGone: the project has no API key with that id. Only
	// answered to members of the project's organization.
	CodeAPIKeyGone ErrCode = "api_key_gone"
	// CodeKeyLimitReached: the project already has as many active API keys
	// as it may (ingest.max_keys_per_project); revoke one first.
	CodeKeyLimitReached ErrCode = "key_limit_reached"
	// CodeKeyNotActive: the API key is revoked, expired or already rotated,
	// so it cannot be rotated.
	CodeKeyNotActive ErrCode = "key_not_active"
	// CodeNotOrgMember: a project role can only be granted to a member of
	// the project's organization; invite the person to the organization
	// first.
	CodeNotOrgMember ErrCode = "not_org_member"
	// CodeMemberLimitReached: the project already has as many people added
	// directly as it may (access.max_direct_members_per_project).
	CodeMemberLimitReached ErrCode = "member_limit_reached"
	// CodeEnvironmentInUse: the environment has data within retention, or
	// an active API key or a health check refers to it, so it cannot be
	// deleted; hide it instead.
	CodeEnvironmentInUse ErrCode = "environment_in_use"
	// CodeConfirmationMismatch: a destructive action's confirmation (the
	// project slug for a project delete) does not match; nothing changed.
	CodeConfirmationMismatch ErrCode = "confirmation_mismatch"
	// CodeForbidden: authenticated and able to see the resource, but not
	// allowed to perform the action.
	CodeForbidden ErrCode = "forbidden"
	// CodeNotFound: the organization or project does not exist, or the
	// caller cannot see it; the two cannot be told apart.
	CodeNotFound ErrCode = "not_found"
	// CodeAuthzUnavailable: permissions could not be checked (SpiceDB is
	// down or unreachable), so the request was refused (fail closed).
	// retry_after says when to try again.
	CodeAuthzUnavailable ErrCode = "authz_unavailable"
	// CodePendingReplaced: the 2FA code was for a pending secret that a
	// newer setup (another tab) has replaced; scan the new QR code.
	CodePendingReplaced ErrCode = "pending_replaced"
	// CodeInternal: an unexpected server failure. Details stay in the logs.
	CodeInternal ErrCode = "internal_error"
)

// catalogueEntry is the fixed HTTP status, title and detail of one code. The
// detail is static on purpose: handlers cannot pass request-specific text,
// so no problem can echo an email address or say whether it exists.
type catalogueEntry struct {
	status int
	title  string
	detail string
}

var catalogue = map[ErrCode]catalogueEntry{
	CodeInvalidRequest:               {http.StatusBadRequest, "Invalid request", "The request cannot be processed."},
	CodeInvalidCode:                  {http.StatusBadRequest, "Invalid code", "The code is incorrect."},
	CodeCodeExpired:                  {http.StatusBadRequest, "Code expired", "The code has expired. Request a new one."},
	CodeBackupCodeUsed:               {http.StatusBadRequest, "Backup code already used", "This backup code was already used. Each code works once."},
	CodeCodeUsed:                     {http.StatusBadRequest, "Code already used", "This code was already used. Use a newer one."},
	CodeTooManyAttempts:              {http.StatusTooManyRequests, "Too many attempts", "Too many incorrect attempts. Request a new code."},
	CodeResendCooldown:               {http.StatusTooManyRequests, "Email just sent", "A sign-in email was sent moments ago. Wait before asking for another."},
	CodeRateLimited:                  {http.StatusTooManyRequests, "Rate limited", "Too many requests. Try again later."},
	CodeUnauthenticated:              {http.StatusUnauthorized, "Unauthenticated", "Sign in to continue."},
	CodeInvalidToken:                 {http.StatusUnauthorized, "Invalid token", "The token is invalid or has been revoked."},
	CodeSessionExpired:               {http.StatusUnauthorized, "Session expired", "The session has expired. Sign in again."},
	CodeTwoFactorRequired:            {http.StatusUnauthorized, "Two-factor authentication required", "A second factor is required to finish signing in."},
	CodeInvalidTOTP:                  {http.StatusUnauthorized, "Invalid authentication code", "The authentication code is incorrect."},
	CodePasskeyUnknown:               {http.StatusUnauthorized, "Unknown passkey", "This passkey is not registered."},
	CodePasskeyFailed:                {http.StatusUnauthorized, "Passkey verification failed", "The passkey could not be verified."},
	CodePasskeyExists:                {http.StatusConflict, "Passkey already registered", "This passkey is already registered."},
	CodePasskeyAccountMismatch:       {http.StatusConflict, "Passkey for another account", "This passkey belongs to a different account than the one entered. Confirm to sign in to it."},
	CodePasskeyGone:                  {http.StatusGone, "Passkey removed", "The passkey was removed or is not on this account."},
	CodeOAuthStateMismatch:           {http.StatusBadRequest, "Sign-in state mismatch", "The sign-in attempt could not be matched. Start again."},
	CodeOAuthEmailUnverified:         {http.StatusForbidden, "Email not verified", "The provider did not confirm a verified email address."},
	CodeInviteExpired:                {http.StatusGone, "Invitation expired", "The invitation has expired or was revoked."},
	CodeInviteEmailMismatch:          {http.StatusForbidden, "Invitation email mismatch", "The invitation was sent to a different email address."},
	CodeInviteEmailUnverified:        {http.StatusForbidden, "Email not verified", "Verify your email address to accept this invitation."},
	CodeInviteMalformed:              {http.StatusBadRequest, "Invitation link incomplete", "The invitation link is incomplete. Open it again from the email."},
	CodeInviteAccepted:               {http.StatusGone, "Invitation accepted", "The invitation was already accepted."},
	CodeInviteRevoked:                {http.StatusGone, "Invitation withdrawn", "The invitation was withdrawn."},
	CodeInviteReplaced:               {http.StatusGone, "Invitation replaced", "A newer invitation was sent to this address. Use the newest email."},
	CodeOrgDeleted:                   {http.StatusGone, "Organization deleted", "The organization this invitation is to was deleted."},
	CodeInvitationNotPending:         {http.StatusConflict, "Invitation not pending", "The invitation was already accepted, revoked or has expired."},
	CodeOwnerTransferRequired:        {http.StatusConflict, "Ownership transfer required", "Transfer ownership of your organizations before deleting your account."},
	CodeAlreadyEnabled:               {http.StatusConflict, "Already enabled", "Two-factor authentication is already enabled."},
	CodePendingReplaced:              {http.StatusConflict, "Setup started again", "Two-factor setup was started again elsewhere, so this QR code no longer works."},
	CodeNotEnabled:                   {http.StatusConflict, "Not enabled", "Two-factor authentication is not enabled."},
	CodeReauthRequired:               {http.StatusForbidden, "Recent sign-in required", "Sign in again to continue."},
	CodeEmailTaken:                   {http.StatusConflict, "Email taken", "Another account already uses this email address."},
	CodeAccountExists:                {http.StatusConflict, "Account exists", "An account already uses this email address. Sign in instead."},
	CodeAccountDeleting:              {http.StatusConflict, "Account scheduled for deletion", "This account was deleted and will be removed for good after delete_after. Restore it with a new email code."},
	CodeSlugTaken:                    {http.StatusConflict, "Slug taken", "This slug is not available. Pick another one."},
	CodeRecoveryNotReady:             {http.StatusConflict, "Recovery not ready", "Account recovery is still in its waiting period. Try again after it ends."},
	CodeSlugImmutable:                {http.StatusConflict, "Slug cannot be changed", "This slug cannot be changed."},
	CodeDomainNotAllowed:             {http.StatusBadRequest, "Domain not allowed", "Public email domains cannot be claimed by an organization."},
	CodeDomainNotVerified:            {http.StatusUnprocessableEntity, "Domain not verified", "You can only allow joining with a domain your own verified email is at."},
	CodeDomainTaken:                  {http.StatusConflict, "Domain taken", "Another organization already allows joining with this domain."},
	CodeLastOwner:                    {http.StatusConflict, "Last owner", "An organization must keep at least one owner."},
	CodeMemberGone:                   {http.StatusGone, "Member gone", "The user is not a member of this organization."},
	CodeAPIKeyGone:                   {http.StatusGone, "API key gone", "The project has no such API key."},
	CodeKeyLimitReached:              {http.StatusConflict, "API key limit reached", "This project has as many active API keys as it may have. Revoke one first."},
	CodeKeyNotActive:                 {http.StatusConflict, "API key not active", "The API key is revoked, expired or already rotated."},
	CodeNotOrgMember:                 {http.StatusConflict, "Not an organization member", "Only members of the project's organization can be added to it."},
	CodeMemberLimitReached:           {http.StatusConflict, "Member limit reached", "This project has as many people added directly as it may have. Remove someone first."},
	CodeEnvironmentInUse:             {http.StatusConflict, "Environment in use", "This environment has data or is used by an API key or a health check. Hide it instead."},
	CodeConfirmationMismatch:         {http.StatusUnprocessableEntity, "Confirmation mismatch", "The confirmation does not match. Type it exactly as shown."},
	CodeSSORequired:                  {http.StatusForbidden, "Single sign-on required", "This organization requires single sign-on. Sign in through its identity provider."},
	CodeSSONotConfigured:             {http.StatusConflict, "Single sign-on not configured", "This organization has no single sign-on connection."},
	CodeSSOUntested:                  {http.StatusConflict, "Single sign-on untested", "Sign in through single sign-on at least once before enforcing it."},
	CodeSSODomainTaken:               {http.StatusConflict, "Domain enforced elsewhere", "Another organization already enforces single sign-on for this domain."},
	CodeGitHubAppNotCreated:          {http.StatusConflict, "GitHub App not created", "This install has not created its GitHub App yet. An instance admin creates it first."},
	CodeGitHubAppExists:              {http.StatusConflict, "GitHub App already created", "This install has already created its GitHub App."},
	CodeInvalidState:                 {http.StatusBadRequest, "Invalid state", "This link is not valid or has expired. Start again."},
	CodeInstallationNotFound:         {http.StatusUnprocessableEntity, "Installation not recognised", "GitHub does not recognise that installation of this install's GitHub App, or your GitHub account cannot access it."},
	CodeInstallationTaken:            {http.StatusConflict, "Installation connected elsewhere", "Another organization already connected this installation."},
	CodeRepositoryConnectionNotFound: {http.StatusConflict, "Repositories not connected", "This organization has not connected its repositories."},
	CodeRepositoryConnectionBroken:   {http.StatusConflict, "Connection broken", "GitHub or GitLab no longer honours this organization's connection. Connect again."},
	CodeRepositoryNotConnected:       {http.StatusUnprocessableEntity, "Repository not connected", "This repository is not one the organization's connection grants."},
	CodeGitHubUnavailable:            {http.StatusBadGateway, "GitHub unavailable", "GitHub could not be reached or refused the request. Try again shortly."},
	CodeGitLabUnavailable:            {http.StatusBadGateway, "GitLab unavailable", "GitLab could not be reached or refused the request. Try again shortly."},
	CodeForbidden:                    {http.StatusForbidden, "Forbidden", "You do not have permission to perform this action."},
	CodeNotFound:                     {http.StatusNotFound, "Not found", "The resource does not exist or you do not have access to it."},
	CodeAuthzUnavailable:             {http.StatusServiceUnavailable, "Authorization unavailable", "Permissions could not be checked. Try again shortly."},
	CodeInternal:                     {http.StatusInternalServerError, "Internal error", "Something went wrong."},
}

// Status returns the HTTP status for code (500 for an unknown code).
func (c ErrCode) Status() int {
	if e, ok := catalogue[c]; ok {
		return e.status
	}
	return http.StatusInternalServerError
}

// Problem is the RFC 9457 problem body every identity endpoint returns on
// failure: Huma's ErrorModel plus the `code` and `retry_after` extension
// members. It is served as application/problem+json.
type Problem struct {
	huma.ErrorModel
	// Code is the stable machine-readable error code the UI maps to copy.
	Code ErrCode `json:"code" doc:"Stable machine-readable error code; see docs/architecture/identity.md."`
	// RetryAfter is the number of seconds to wait before retrying (rate
	// limits and lockouts). It mirrors the Retry-After header.
	RetryAfter int `json:"retry_after,omitempty" minimum:"1" doc:"Seconds to wait before retrying."`
	// DeleteAfter is when a deleted account is removed for good
	// (account_deleting only).
	DeleteAfter *time.Time `json:"delete_after,omitempty" doc:"When the deleted account is removed for good (account_deleting only)."`
	// Suggestions are free alternative slugs (slug_taken only).
	Suggestions []string `json:"suggestions,omitempty" maxItems:"3" doc:"Free alternative slugs (slug_taken only)."`
	// StartURL is where to start the SSO sign-in of the organization that
	// enforces it (sso_required only).
	StartURL string `json:"start_url,omitempty" doc:"Where to send the browser to sign in through the organization's identity provider (sso_required only)."`
	// PendingToken finishes a passkey sign-in once the person confirms the
	// account (passkey_account_mismatch only).
	PendingToken string `json:"pending_token,omitempty" doc:"Send to POST /api/v1/auth/passkeys/login/confirm to sign in to the passkey's account; valid 5 minutes, once (passkey_account_mismatch only)."`
	// Email is the address of the account a verified passkey belongs to
	// (passkey_account_mismatch, and sso_required from a passkey sign-in).
	Email string `json:"email,omitempty" doc:"The account the verified passkey belongs to (passkey_account_mismatch, and sso_required from passkey sign-in)."`
	// AttemptsLeft is how many more wrong guesses the emailed code tolerates
	// (invalid_code from email sign-in only, when the guess was counted).
	AttemptsLeft int `json:"attempts_left,omitempty" minimum:"1" doc:"Wrong guesses the emailed code still tolerates before it locks (invalid_code from email sign-in, when the guess was counted against a live code)."`
	// Invitation says what happened to an invitation link that no longer
	// works (invite_accepted, invite_revoked, invite_replaced, org_deleted,
	// invite_expired).
	Invitation *InvitationGone `json:"invitation,omitempty" doc:"What happened to the invitation (invite_accepted, invite_revoked, invite_replaced, org_deleted and invite_expired only)."`
}

// InvitationGone describes an invitation link that no longer works, so the
// invitation page can say exactly what happened. Only the holder of the
// link sees it, and it shows no more than the pending invitation did.
type InvitationGone struct {
	OrgName     string `json:"org_name" doc:"The organization's name."`
	OrgSlug     string `json:"org_slug" doc:"The organization's slug."`
	InviterName string `json:"inviter_name" doc:"Who sent the invitation (their name, or email when they have none); empty once their account is gone."`
	EmailMasked string `json:"email_masked" doc:"The invited address with most of its local part hidden."`
	// At is when it happened: accepted, revoked, replaced, the organization
	// deleted, or the link expired.
	At time.Time `json:"at" doc:"When the invitation was accepted, revoked or replaced, the organization deleted, or the link expired."`
	// AcceptedByYou: the signed-in user accepted it and is still a member
	// (invite_accepted only).
	AcceptedByYou bool `json:"accepted_by_you,omitempty" doc:"The signed-in user accepted it and is still a member (invite_accepted only)."`
	// Role is the signed-in user's role in the organization now
	// (accepted_by_you only).
	Role string `json:"role,omitempty" enum:"owner,admin,member,viewer" doc:"The signed-in user's role in the organization now (accepted_by_you only)."`
	// Projects are the project roles the invitation carried (accepted_by_you
	// only).
	Projects []InvitationGoneProject `json:"projects,omitempty" doc:"The project roles the invitation carried, by project name (accepted_by_you only)."`
	// ExpiresAt is when the newer invitation's link expires
	// (invite_replaced only).
	ExpiresAt *time.Time `json:"expires_at,omitempty" doc:"When the newer invitation's link expires (invite_replaced only)."`
	// InviterEmail is where to ask for a new invitation (invite_expired and
	// invite_replaced only).
	InviterEmail string `json:"inviter_email,omitempty" doc:"The inviter's email, to ask them for a new invitation (invite_expired and invite_replaced only); empty once their account is gone."`
}

// InvitationGoneProject is a project role an invitation carried.
type InvitationGoneProject struct {
	Name string `json:"name" doc:"The project's name."`
	Role string `json:"role" enum:"admin,editor,viewer" doc:"The project role."`
}

// GetHeaders sets Retry-After when the problem carries a retry delay.
func (p *Problem) GetHeaders() http.Header {
	if p.RetryAfter <= 0 {
		return nil
	}
	return http.Header{"Retry-After": []string{strconv.Itoa(p.RetryAfter)}}
}

// Err builds the problem for code. Unknown codes collapse to internal_error
// so a typo can never leak an unvetted status or message.
func Err(code ErrCode) *Problem {
	e, ok := catalogue[code]
	if !ok {
		code, e = CodeInternal, catalogue[CodeInternal]
	}
	return &Problem{
		ErrorModel: huma.ErrorModel{Status: e.status, Title: e.title, Detail: e.detail},
		Code:       code,
	}
}

// ErrAccountDeleting builds the account_deleting problem for an account
// that is removed for good at deleteAfter.
func ErrAccountDeleting(deleteAfter time.Time) *Problem {
	p := Err(CodeAccountDeleting)
	t := deleteAfter.UTC()
	p.DeleteAfter = &t
	return p
}

// ErrSlugTaken builds the slug_taken problem offering suggestions.
func ErrSlugTaken(suggestions []string) *Problem {
	p := Err(CodeSlugTaken)
	p.Suggestions = suggestions
	return p
}

// ErrInvalidCodeLeft builds the invalid_code problem saying how many more
// wrong guesses the code tolerates.
func ErrInvalidCodeLeft(attemptsLeft int) *Problem {
	p := Err(CodeInvalidCode)
	p.AttemptsLeft = attemptsLeft
	return p
}

// ErrInvitationGone builds the problem for code (invite_accepted,
// invite_revoked, invite_replaced, org_deleted or invite_expired) saying what
// happened to the invitation.
func ErrInvitationGone(code ErrCode, gone InvitationGone) *Problem {
	p := Err(code)
	gone.At = gone.At.UTC()
	if gone.ExpiresAt != nil {
		t := gone.ExpiresAt.UTC()
		gone.ExpiresAt = &t
	}
	p.Invitation = &gone
	return p
}

// ErrSSORequired builds the sso_required problem pointing at startURL, the
// SSO start of the organization that enforces it.
func ErrSSORequired(startURL string) *Problem {
	p := Err(CodeSSORequired)
	p.StartURL = startURL
	return p
}

// ErrPasskeyAccountMismatch builds the passkey_account_mismatch problem for
// the passkey's account email, finished with pendingToken.
func ErrPasskeyAccountMismatch(pendingToken, email string) *Problem {
	p := Err(CodePasskeyAccountMismatch)
	p.PendingToken = pendingToken
	p.Email = email
	return p
}

// ErrRetryAfter builds the problem for code with a retry delay, rounded up to
// whole seconds (at least one), set as both `retry_after` and Retry-After.
func ErrRetryAfter(code ErrCode, wait time.Duration) *Problem {
	p := Err(code)
	p.RetryAfter = max(1, int(math.Ceil(wait.Seconds())))
	return p
}
