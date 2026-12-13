package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/usercontext"
	"github.com/apilens/apilens/internal/identity"
	identitydb "github.com/apilens/apilens/internal/identity/store/db"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
)

// UserContextPath is the path of the signed-in user's context.
const UserContextPath = server.APIPrefix + "/users/me/context"

// ContextService reads the signed-in user's context;
// *usercontext.Service satisfies it.
type ContextService interface {
	Get(ctx context.Context, user uuid.UUID) (usercontext.Context, error)
}

// ContextProject is a project in the user context.
type ContextProject struct {
	ID           string     `json:"id" format:"uuid"`
	Slug         string     `json:"slug"`
	Name         string     `json:"name"`
	Environments []string   `json:"environments" doc:"The project's environment names, sorted."`
	AppCount     int        `json:"app_count" minimum:"0" doc:"The number of the project's active (not deleted) apps."`
	Role         string     `json:"role" enum:"admin,editor,viewer" doc:"The signed-in user's effective project role: the highest one any source grants (organization role, project default access, direct grant)."`
	PausedAt     *time.Time `json:"paused_at" nullable:"true" doc:"When ingest was paused for the project (the ingest edge answers 403 project_paused to its keys); null while ingest is accepted."`
}

// ContextOrg is an organization in the user context.
type ContextOrg struct {
	ID               string           `json:"id" format:"uuid"`
	Slug             string           `json:"slug"`
	Name             string           `json:"name"`
	Role             string           `json:"role" enum:"owner,admin,member,viewer" doc:"The signed-in user's role in the organization."`
	Projects         []ContextProject `json:"projects" doc:"The organization's active projects the user can view, ordered by name. A restricted project appears only for org owners and admins and people granted a project role."`
	RequireTwoFactor bool             `json:"require_two_factor" doc:"Whether the organization requires two-factor authentication of its members."`
}

// OnboardingState is where the user stands in onboarding.
type OnboardingState struct {
	Step      *string `json:"step" doc:"The onboarding step to resume at; null before onboarding starts."`
	Completed bool    `json:"completed" doc:"Whether onboarding is finished."`
}

// Sections are the console sections this install has released
// (sections.* in the configuration). The console shows "Coming soon" for a
// section that is off.
type Sections struct {
	Incidents            bool `json:"incidents" doc:"Whether the Incidents pages and the open-incident badge are released."`
	Errors               bool `json:"errors" doc:"Whether the Errors page (issues) is released."`
	NotificationChannels bool `json:"notification_channels" doc:"Whether the Notification channels settings are released."`
	Detectors            bool `json:"detectors" doc:"Whether the Detector settings are released and built-in detectors run."`
	Rum                  bool `json:"rum" doc:"Whether Session replay of the browser app is released."`
	Logs                 bool `json:"logs" doc:"Whether the Logs page is released."`
}

// UserContext is the response body of GET /api/v1/users/me/context.
type UserContext struct {
	User                   identity.Me         `json:"user"`
	Orgs                   []ContextOrg        `json:"orgs" doc:"The organizations the user belongs to, ordered by name."`
	LastProjectSlug        *string             `json:"last_project_slug" doc:"The project the user last opened (preferences.last_project_slug, set with PATCH /api/v1/users/me); null when unset or no longer visible to the user."`
	Onboarding             OnboardingState     `json:"onboarding"`
	Sections               Sections            `json:"sections" doc:"The console sections this install has released; the same for every user."`
	TwoFactorSetupRequired bool                `json:"two_factor_setup_required" doc:"True when an organization of the user requires two-factor authentication and they have no second factor: the session can only set one up (everything outside /auth and /users/me answers 403 two_factor_required) until a token issued after setup."`
	InstanceAdmin          bool                `json:"instance_admin" doc:"Whether the user administers this install: their email is in identity.instance_admins (empty by default). Instance admins create the install's GitHub App; the console hides that page from everyone else."`
	Capabilities           map[string][]string `json:"capabilities" doc:"Per project slug, the actions the user may perform there (project.read, project.update, project.delete, api_keys.create, api_keys.revoke, capture.manage, alerts.manage, incidents.respond, access.manage, audit.read, members.invite, members.remove, billing.manage). Every project in orgs has an entry, listing actions in this order. Computed from SpiceDB; the UI gates on these, the server still checks every request."`
}

// UserContextOutput is the response of GET /api/v1/users/me/context.
type UserContextOutput struct {
	Body UserContext
}

// Context serves GET /api/v1/users/me/context.
type Context struct {
	svc      ContextService
	logger   *slog.Logger
	sections Sections
	admins   InstanceAdmins
}

// NewContext returns the user context endpoint over svc.
func NewContext(svc ContextService, logger *slog.Logger) *Context {
	return &Context{svc: svc, logger: logger}
}

// WithSections reports the released console sections with every context
// (all off when never called).
func (c *Context) WithSections(s config.SectionsConfig) *Context {
	c.sections = Sections(s)
	return c
}

// WithInstanceAdmins reports whether the user is an instance admin with
// every context (never when not called).
func (c *Context) WithInstanceAdmins(a InstanceAdmins) *Context {
	c.admins = a
	return c
}

// Register mounts the operation. It declares the session scheme, so
// authn.Middleware must be installed on api before.
func (c *Context) Register(api huma.API) {
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-user-context",
		Method:      http.MethodGet,
		Path:        UserContextPath,
		Summary:     "Get the signed-in user's context",
		Description: "Returns in one call what the app shell needs: the user, their organizations with their role and each organization's projects and environments, the last opened project, the onboarding state and, per project, the actions the user may perform. " +
			"Capabilities are computed with one SpiceDB `CheckBulkPermissions` call; when SpiceDB cannot answer, the call fails with `authz_unavailable` rather than returning partial capabilities. " +
			"A user deleted while their access token is still valid answers `session_expired`.",
		Tags:     []string{server.TagUsers},
		Security: []map[string][]string{{authn.SchemeSession: {}}},
	}, identity.CodeUnauthenticated, identity.CodeSessionExpired, identity.CodeAuthzUnavailable, identity.CodeInternal), c.get)
}

func (c *Context) get(ctx context.Context, _ *struct{}) (*UserContextOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	uc, err := c.svc.Get(ctx, p.UserID)
	if errors.Is(err, usercontext.ErrNotFound) {
		return nil, identity.Err(identity.CodeSessionExpired)
	}
	if errors.Is(err, authz.ErrUnavailable) {
		// Fail closed: no context rather than one with missing capabilities.
		c.logger.WarnContext(ctx, "get user context: capabilities unavailable", "error", err)
		return nil, identity.ErrRetryAfter(identity.CodeAuthzUnavailable, time.Second)
	}
	if err != nil {
		c.logger.ErrorContext(ctx, "get user context", "error", err)
		return nil, identity.Err(identity.CodeInternal)
	}
	out := toUserContext(uc, p.AMR)
	out.TwoFactorSetupRequired = p.SetupTwoFactor
	out.Sections = c.sections
	if c.admins != nil {
		if out.InstanceAdmin, err = c.admins.IsInstanceAdmin(ctx, p.UserID); err != nil {
			c.logger.ErrorContext(ctx, "check instance admin", "error", err)
			return nil, identity.Err(identity.CodeInternal)
		}
	}
	return &UserContextOutput{Body: out}, nil
}

func toUserContext(uc usercontext.Context, amr []string) UserContext {
	out := UserContext{
		User:         identity.NewMe(identitydb.User(uc.User), amr),
		Orgs:         make([]ContextOrg, 0, len(uc.Orgs)),
		Onboarding:   onboardingState(uc.User.Onboarding),
		Capabilities: uc.Capabilities,
	}
	if out.Capabilities == nil {
		out.Capabilities = map[string][]string{}
	}
	if uc.LastProjectSlug != "" {
		out.LastProjectSlug = &uc.LastProjectSlug
	}
	for _, o := range uc.Orgs {
		org := ContextOrg{
			ID: o.ID.String(), Slug: o.Slug, Name: o.Name, Role: o.Role,
			Projects:         make([]ContextProject, 0, len(o.Projects)),
			RequireTwoFactor: o.RequireTwoFactor,
		}
		for _, pr := range o.Projects {
			envs := pr.Environments
			if envs == nil {
				envs = []string{}
			}
			org.Projects = append(org.Projects, ContextProject{ID: pr.ID.String(), Slug: pr.Slug, Name: pr.Name, Environments: envs, AppCount: pr.AppCount, Role: pr.Role, PausedAt: utcPtr(pr.PausedAt)})
		}
		out.Orgs = append(out.Orgs, org)
	}
	return out
}

// onboardingState reads the step and completion from the stored onboarding
// object (written by the onboarding flow): `step` is a string, and onboarding
// is completed when `completed` is true or `completed_at` is set.
// Unreadable state reads as not started.
func onboardingState(raw []byte) OnboardingState {
	var stored struct {
		Step        any `json:"step"`
		Completed   any `json:"completed"`
		CompletedAt any `json:"completed_at"`
	}
	var out OnboardingState
	if json.Unmarshal(raw, &stored) != nil {
		return out
	}
	if s, ok := stored.Step.(string); ok && s != "" {
		out.Step = &s
	}
	done, _ := stored.Completed.(bool)
	at, _ := stored.CompletedAt.(string)
	out.Completed = done || at != ""
	return out
}
