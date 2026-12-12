// Package api is the control-plane API role: organizations, projects, apps,
// members and keys. It mounts its operations on the typed API.
package api

import (
	"log/slog"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

// Deps are what the control-plane operations run on. Zero values are enough
// when only the OpenAPI document is read.
type Deps struct {
	Orgs     OrgService
	Members  MemberService
	Projects ProjectService
	APIKeys  APIKeyService
	Privacy  PrivacyService
	// AIContent reads and sets whether LLM call content is stored (P8.3).
	AIContent AIContentService
	Capture   CaptureService
	Context   ContextService
	// Apps manages a project's apps; AppRejections (nil without Valkey)
	// reads the records ingest refused because of their app.
	Apps          AppService
	AppRejections AppRejectionReader
	// Access reads who has access to a project and why.
	Access AccessService
	// Audit lists the audit events of organizations and projects.
	Audit AuditService
	// Guard authorizes every operation on an organization (authz.Require);
	// nil refuses them with authz_unavailable (fail closed).
	Guard *authz.Guard
	// Roles answers the checks that give a user's effective project role;
	// nil answers authz_unavailable where a role is returned.
	Roles   RoleChecker
	Limiter *ratelimit.Limiter
	Limits  config.RateLimitsConfig
	Logger  *slog.Logger
	// SensitiveActionMaxAge is identity.sensitive_action_max_age: how old a
	// sign-in may be for sensitive operations (authz.RequireRecentAuth).
	// Zero means authz.DefaultRecentAuth.
	SensitiveActionMaxAge time.Duration
	// AuditRetentionDays is audit.retention: how many days audit events are
	// kept (0 forever), reported with every audit event listing.
	AuditRetentionDays int
	// Sections is sections.*: the console sections this install has
	// released, reported with the user context.
	Sections config.SectionsConfig

	// Invitations may be nil when only the OpenAPI document is read.
	Invitations InvitationService

	// SSO manages organizations' SSO connections; Issuer is the identity
	// issuer URL their redirect and start URLs are under.
	SSO    SSOService
	Issuer string

	// Repositories manages the install's GitHub App and the organizations'
	// Repository connections; InstanceAdmins decides who creates the App; PublicUIURL is the console
	// origin GitHub redirects back to.
	Repositories   RepositoryService
	InstanceAdmins InstanceAdmins
	PublicUIURL    string
}

// Register mounts the control-plane operations on api. They declare the
// session scheme, so authn.Middleware must be installed on api before.
func Register(api huma.API, d Deps) {
	NewOrgs(d.Orgs, d.Guard, d.Limiter, ratelimit.Rate(d.Limits.SlugCheckPerUser), d.Logger).Register(api)
	NewMembers(d.Members, d.Guard, d.Logger).Register(api)
	var guard ProjectAuthorizer
	if d.Guard != nil {
		guard = d.Guard
	}
	NewProjects(d.Projects, d.Guard, d.Roles, d.Limiter, ratelimit.Rate(d.Limits.SlugCheckPerUser), d.Logger).WithRecentAuth(d.SensitiveActionMaxAge).Register(api)
	NewAPIKeys(d.APIKeys, guard, d.Logger).WithRecentAuth(d.SensitiveActionMaxAge).Register(api)
	NewPrivacy(d.Privacy, guard, d.Logger).Register(api)
	NewAIContent(d.AIContent, guard, d.Guard, d.Logger).Register(api)
	NewCapturePolicies(d.Capture, d.Guard, d.Logger).Register(api)
	NewApps(d.Apps, d.AppRejections, guard, d.Logger).Register(api)
	NewAccess(d.Access, guard, d.Logger).WithRecentAuth(d.SensitiveActionMaxAge).Register(api)
	NewAuditEvents(d.Audit, guard, d.Guard, d.Logger).WithRetention(d.AuditRetentionDays).Register(api)
	NewContext(d.Context, d.Logger).WithSections(d.Sections).WithInstanceAdmins(d.InstanceAdmins).Register(api)
	NewInvitations(d.Invitations, d.Logger).WithAuthorizer(guard).Register(api)
	NewSSOConnections(d.SSO, d.Guard, d.Issuer, d.Logger).Register(api)
	NewRepositoryConnections(d.Repositories, d.Guard, d.InstanceAdmins, d.PublicUIURL, d.Logger).Register(api)
}
