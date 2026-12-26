package email

import "fmt"

// Built-in templates (templates/*.tmpl) and the job data each one needs.
// Times are time.Time values (RFC 3339 strings once the job is stored);
// links are built from identity.public_ui_url by the template, so jobs carry
// tokens, never URLs.
const (
	// TemplateAuthCode: code (6 digits), expires_in (for example
	// "15 minutes"), and optionally device (the requesting browser, "Chrome
	// on macOS"), location (approximate, "Mumbai, India"; left out when
	// unknown) and time. No sign-in link: the email carries only the code.
	TemplateAuthCode = "auth_code"
	// TemplateAuthNoAccount: email. Sent instead of auth_code when someone
	// asks to sign in with an address that has no account; links to
	// /sign-up?email=.
	TemplateAuthNoAccount = "auth_no_account"
	// TemplateEmailChange: code (6 digits), expires_in, and optionally
	// current (the address the account moves from). Sent to the new
	// address of an email change.
	TemplateEmailChange = "email_change"
	// TemplateNewSignin: device, ip, time, and optionally method (how they
	// signed in: "Email code", "Passkey", "Google", "GitHub", "SSO") and
	// location. Links to the Sessions page.
	TemplateNewSignin = "new_signin"
	// TemplateInvitation: org, inviter, role, token (for /invite/{token}),
	// expires_at, email (the invited address), optionally inviter_email,
	// and projects, a list of {name, role}, one per project role the
	// invitation grants (may be empty). The subject names the project when
	// there is exactly one.
	TemplateInvitation = "invitation"
	// TemplateInvitationAccepted: org, org_slug (for the Team link), member
	// (name, else email), email (the member's address), role, projects (a
	// list of {name, role}) and time. Sent to the inviter when someone
	// joins through their invitation, unless they turned off the
	// team_emails preference.
	TemplateInvitationAccepted = "invitation_accepted"
	// TemplateOrgTwoFactorRequired: org (name). Sent to each
	// member without a second factor when an admin turns on the
	// organization's two-step verification rule.
	TemplateOrgTwoFactorRequired = "org_two_factor_required"
	// TemplateSecurityChange: change (one of the SecurityChange values),
	// device, ip, time, and optionally detail (the passkey's name for
	// passkey changes, the new address for email_changed). Links to the
	// Security page.
	TemplateSecurityChange = "security_change"
	// TemplateRecoveryRequested: token (for the cancel link), ip, time,
	// ready_at.
	TemplateRecoveryRequested = "recovery_requested"
	// TemplateRecoveryReady: token (for the status and cancel links).
	// Scheduled at the request's ready_at by internal/controlplane/identity/recovery.
	TemplateRecoveryReady = "recovery_ready"
	// TemplateAlertTriggered: rule, app, environment, metric (label),
	// value, threshold (for example "> 5%"), window (for example
	// "5 minutes"), started_at, project (slug) and event (id) for the
	// incident link, optionally rule_id (for the Edit this rule link) and
	// unsubscribe (UnsubscribeKey). Values come preformatted from
	// internal/features/alerts.
	TemplateAlertTriggered = "alert_triggered"
	// TemplateAlertResolved: the alert_triggered data with value the latest
	// evaluated value, plus ended_at and optionally duration ("18 minutes").
	TemplateAlertResolved = "alert_resolved"
	// TemplateIncident: reference ("INC-42"), event (opened, resolved or
	// reopened), title, severity, state, environment, apps (names, may be
	// empty), impact (the Impact line, for example "38 consumers · 4
	// endpoints · 41% failing"; empty until computed), duration (for
	// example "5 minutes"), started_at, ended_at
	// (empty until resolved), project (slug) and ref (the number) for the
	// /project/<project>/incidents/<ref> link, optionally unsubscribe
	// (UnsubscribeKey), from internal/features/alerts.
	TemplateIncident = "incident"
	// TemplateReauthCode: code (6 digits), expires_in. Sent to the signed-in
	// user's address when they confirm who they are again before a
	// sensitive action (re-authentication); no sign-in link.
	TemplateReauthCode = "reauth_code"
	// TemplateProjectChange: change (one of the ProjectChange values),
	// project (name), slug (for the project links), actor (name or email
	// of who made the change), detail (the key name for key changes, the
	// new default access for default_access_changed, else empty), time,
	// and optionally prefix (the key's display prefix). Sent to project
	// admins by internal/controlplane/notify unless they turned off the
	// security_emails preference.
	TemplateProjectChange = "project_change"
	// TemplateProjectDeletionScheduled: project (name), slug, actor, time
	// and purge_at (when the project is removed for good). Sent to every
	// project admin, whatever their security_emails preference.
	TemplateProjectDeletionScheduled = "project_deletion_scheduled"
	// TemplateAPIKeyExpiring: project (name), slug, key (the key name),
	// prefix (its display prefix) and expires_at. Sent once per key, about
	// 7 days before it expires, to project admins by the hourly API key
	// expiry job (internal/controlplane/apikeys) unless they turned off the
	// security_emails preference.
	TemplateAPIKeyExpiring = "api_key_expiring"
	// TemplateWelcome: name (the user's first name, may be empty) and org
	// (their first organization's name) and org_slug. Sent once per user,
	// after their first organization is created. Replies go to
	// email.support_email when it is set.
	TemplateWelcome = "welcome"
	// TemplateAccountDeletionScheduled: email (the account's address) and
	// delete_after (when it is removed for good). Always sent when an
	// account is deleted, whatever its preferences.
	TemplateAccountDeletionScheduled = "account_deletion_scheduled"
)

// UnsubscribeKey is the job data key of an alert email's unsubscribe token.
// When present, Render sets Message.Unsubscribe (List-Unsubscribe) and the
// template links "Stop these emails" to /unsubscribe/<token>.
const UnsubscribeKey = "unsubscribe"

// alertTemplates are sent from email.alerts_from when it is set.
var alertTemplates = map[string]bool{
	TemplateAlertTriggered: true, TemplateAlertResolved: true, TemplateIncident: true,
}

// replyToSupport are the templates whose replies go to
// email.support_email, when it is set.
var replyToSupport = map[string]bool{TemplateWelcome: true}

// Values of the project_change template's change field. An unknown value
// fails the render.
const (
	ProjectChangeKeyCreated           = "api_key_created"
	ProjectChangeKeyRotated           = "api_key_rotated"
	ProjectChangeKeyRevoked           = "api_key_revoked"
	ProjectChangeDefaultAccessChanged = "default_access_changed"
	ProjectChangeRestored             = "project_restored"
	ProjectChangePaused               = "project_paused"
	ProjectChangeResumed              = "project_resumed"
)

// ProjectChanges lists every ProjectChange value in display order.
var ProjectChanges = []string{
	ProjectChangeKeyCreated, ProjectChangeKeyRotated, ProjectChangeKeyRevoked,
	ProjectChangeDefaultAccessChanged,
	ProjectChangeRestored, ProjectChangePaused, ProjectChangeResumed,
}

// ProjectCopy is the wording of one project_change email.
type ProjectCopy struct {
	Subject   string // sentence case, no trailing full stop; also the heading
	Preheader string // the inbox preview line
	Summary   string // one sentence for the body
	Path      string // UI page the button opens, under /project/<slug>
	Button    string // button label
	Key       bool   // whether detail names an API key (the Key row)
}

// projectChangeCopy returns the copy for change in project, made by actor;
// detail is the key name or the new default access. It is a template
// function: the template that prints the copy escapes it.
func projectChangeCopy(change, project, actor, detail string) (ProjectCopy, error) {
	keys := ProjectCopy{Path: "/access", Button: "Review API keys", Key: true}
	danger := ProjectCopy{Path: "/settings/danger", Button: "Open project settings"}
	var c ProjectCopy
	switch change {
	case ProjectChangeKeyCreated:
		c = keys
		c.Subject = fmt.Sprintf("An API key was created in %s", project)
		c.Preheader = fmt.Sprintf("%s created “%s”", actor, detail)
		c.Summary = fmt.Sprintf("%s created the API key “%s” in the project %s.", actor, detail, project)
	case ProjectChangeKeyRotated:
		c = keys
		c.Subject = fmt.Sprintf("An API key was rotated in %s", project)
		c.Preheader = fmt.Sprintf("%s rotated “%s”", actor, detail)
		c.Summary = fmt.Sprintf("%s rotated the API key “%s” in the project %s. The old secret stops working when the overlap window ends.", actor, detail, project)
	case ProjectChangeKeyRevoked:
		c = keys
		c.Subject = fmt.Sprintf("An API key was revoked in %s", project)
		c.Preheader = fmt.Sprintf("%s revoked “%s”", actor, detail)
		c.Summary = fmt.Sprintf("%s revoked the API key “%s” in the project %s. SDKs that use it can no longer send data.", actor, detail, project)
	case ProjectChangeDefaultAccessChanged:
		c = ProjectCopy{Path: "/access", Button: "Review access"}
		c.Subject = fmt.Sprintf("Default access to %s changed", project)
		c.Preheader = fmt.Sprintf("%s changed what organization members get", actor)
		c.Summary = fmt.Sprintf("%s changed what organization members get on the project %s to: %s.", actor, project, detail)
	case ProjectChangeRestored:
		c = danger
		c.Subject = fmt.Sprintf("The project %s was restored", project)
		c.Preheader = fmt.Sprintf("%s cancelled its deletion", actor)
		c.Summary = fmt.Sprintf("%s restored the project %s. Its deletion is cancelled and ingest is accepted again.", actor, project)
	case ProjectChangePaused:
		c = danger
		c.Subject = fmt.Sprintf("The project %s was paused", project)
		c.Preheader = fmt.Sprintf("%s paused it; ingest is rejected", actor)
		c.Summary = fmt.Sprintf("%s paused the project %s. Ingest is rejected until it is resumed.", actor, project)
	case ProjectChangeResumed:
		c = danger
		c.Subject = fmt.Sprintf("The project %s was resumed", project)
		c.Preheader = fmt.Sprintf("%s resumed it; ingest is accepted again", actor)
		c.Summary = fmt.Sprintf("%s resumed the project %s. Ingest is accepted again.", actor, project)
	default:
		return ProjectCopy{}, fmt.Errorf("project_change: unknown change %q", change)
	}
	return c, nil
}

// Values of the security_change template's change field. An unknown value
// fails the render rather than sending a vague alert.
const (
	SecurityChangePasskeyAdded      = "passkey_added"
	SecurityChangePasskeyRemoved    = "passkey_removed"
	SecurityChangeTOTPEnabled       = "totp_enabled"
	SecurityChangeTOTPDisabled      = "totp_disabled"
	SecurityChangeTOTPReplaced      = "totp_replaced"
	SecurityChangeBackupCodesReset  = "backup_codes_regenerated"
	SecurityChangeEmailChanged      = "email_changed"
	SecurityChangeRecoveryCompleted = "recovery_completed"
)

// securityChanges lists every SecurityChange value in display order.
var securityChanges = []string{
	SecurityChangePasskeyAdded, SecurityChangePasskeyRemoved,
	SecurityChangeTOTPEnabled, SecurityChangeTOTPDisabled, SecurityChangeTOTPReplaced, SecurityChangeBackupCodesReset,
	SecurityChangeEmailChanged, SecurityChangeRecoveryCompleted,
}

// SecurityCopy is the wording of one security_change email (Figma
// E6–E13).
type SecurityCopy struct {
	Subject   string // sentence case, no trailing full stop
	Preheader string // the inbox preview line
	Heading   string
	Summary   string // the body paragraph
	Change    string // the Change row's value
	Button    string // the button's label; it opens /settings/security
}

// securityChangeCopy returns the copy for change; detail is the passkey's
// name for passkey changes and the new address for email_changed, and may
// be empty. An unknown change is an error. It is a template function: the
// template that prints the copy escapes it.
func securityChangeCopy(change string, detail any) (SecurityCopy, error) {
	d, _ := detail.(string)
	settings := "Open security settings"
	switch change {
	case SecurityChangePasskeyAdded:
		c := SecurityCopy{
			Subject: "A passkey was added to your APILens account", Heading: "A passkey was added",
			Preheader: "A new passkey can now be used to sign in",
			Summary:   "A new passkey can now be used to sign in to your account.",
			Change:    "Passkey added", Button: settings,
		}
		if d != "" {
			c.Preheader = fmt.Sprintf("“%s” can now be used to sign in", d)
			c.Summary = fmt.Sprintf("A new passkey, “%s”, can now be used to sign in to your account.", d)
			c.Change += " · " + d
		}
		return c, nil
	case SecurityChangePasskeyRemoved:
		c := SecurityCopy{
			Subject: "A passkey was removed from your APILens account", Heading: "A passkey was removed",
			Preheader: "A passkey can no longer be used to sign in",
			Summary:   "A passkey can no longer be used to sign in to your account.",
			Change:    "Passkey removed", Button: settings,
		}
		if d != "" {
			c.Preheader = fmt.Sprintf("“%s” can no longer be used to sign in", d)
			c.Summary = fmt.Sprintf("The passkey “%s” can no longer be used to sign in to your account.", d)
			c.Change += " · " + d
		}
		return c, nil
	case SecurityChangeTOTPEnabled:
		return SecurityCopy{
			Subject: "Two-step verification is on for your APILens account", Heading: "Two-step verification is on",
			Preheader: "Signing in now asks for a code from your app",
			Summary:   "Signing in now asks for a code from your authenticator app. Keep your backup codes somewhere safe.",
			Change:    "Authenticator app added", Button: settings,
		}, nil
	case SecurityChangeTOTPDisabled:
		return SecurityCopy{
			Subject: "Two-step verification is off for your APILens account", Heading: "Two-step verification is off",
			Preheader: "Signing in no longer asks for an app code",
			Summary:   "Signing in no longer asks for a code from your authenticator app. Your other devices stay signed in.",
			Change:    "Authenticator app removed", Button: "Turn it back on",
		}, nil
	case SecurityChangeTOTPReplaced:
		return SecurityCopy{
			Subject: "Your authenticator app was replaced", Heading: "Your authenticator app was replaced",
			Preheader: "Codes from your old app no longer work",
			Summary:   "Codes from your old app stopped working. Your backup codes still work.",
			Change:    "Authenticator replaced", Button: settings,
		}, nil
	case SecurityChangeBackupCodesReset:
		return SecurityCopy{
			Subject: "New backup codes for your APILens account", Heading: "You have new backup codes",
			Preheader: "Your previous backup codes no longer work",
			Summary:   "New backup codes were made for your account. The old ones stopped working, used or not.",
			Change:    "Backup codes regenerated", Button: settings,
		}, nil
	case SecurityChangeEmailChanged:
		c := SecurityCopy{
			Subject: "The email address on your APILens account changed", Heading: "Your email address changed",
			Preheader: "Sign-in codes now go to your new address",
			Summary:   "Your account now uses a new address. Sign-in codes and alerts go there from now on. This is the last email sent to this address.",
			Change:    "Email address changed", Button: settings,
		}
		if d != "" {
			c.Preheader = "Sign-in codes now go to " + d
			c.Summary = fmt.Sprintf("Your account now uses %s. Sign-in codes and alerts go there from now on. This is the last email sent to this address.", d)
			c.Change += " · " + d
		}
		return c, nil
	case SecurityChangeRecoveryCompleted:
		return SecurityCopy{
			Subject: "Your APILens account was recovered", Heading: "Your account was recovered",
			Preheader: "Two-step verification is off; other sessions signed out",
			Summary:   "Two-step verification was turned off and every other session was signed out. Set up an authenticator again to stay protected.",
			Change:    "Account recovery completed", Button: "Set up two-step verification",
		}, nil
	}
	return SecurityCopy{}, fmt.Errorf("security_change: unknown change %q", change)
}
