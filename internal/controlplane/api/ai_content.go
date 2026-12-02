package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// Paths of the LLM content switches (plan P8.3).
const (
	ProjectAIContentPath = ProjectPath + "/ai-content"
	OrgAIContentPath     = OrgPath + "/ai-content"
)

// AIContentService reads and changes whether LLM call content may be
// stored; *privacy.Service satisfies it.
type AIContentService interface {
	Content(ctx context.Context, projectID uuid.UUID) (privacy.ContentPolicy, error)
	SetProjectContent(ctx context.Context, user, projectID uuid.UUID, store bool) (privacy.ContentPolicy, error)
	OrgContent(ctx context.Context, orgID uuid.UUID) (bool, error)
	SetOrgContent(ctx context.Context, user, orgID uuid.UUID, store bool) (bool, error)
}

// ProjectAIContent is whether a project stores the prompts and replies of its LLM calls.
type ProjectAIContent struct {
	Store    bool `json:"store" doc:"The project's switch: false never stores the prompts and replies of its LLM calls, even when an SDK captures them."`
	OrgStore bool `json:"org_store" doc:"The organization's switch: false never stores content in any of its projects, whatever store says."`
	Stored   bool `json:"stored" doc:"Whether the ingest edge keeps content an SDK sends: store and org_store both true."`
}

// ProjectAIContentOutput is the response of the project content operations.
type ProjectAIContentOutput struct {
	Body ProjectAIContent
}

// PutProjectAIContentInput is the request of PUT /api/v1/projects/{slug}/ai-content.
type PutProjectAIContentInput struct {
	ProjectSlugInput
	Body struct {
		Store bool `json:"store" doc:"false never stores the prompts and replies of the project's LLM calls; true stores what the SDKs capture (they capture none unless turned on)."`
	}
}

// OrgAIContent is whether an organization allows storing LLM call content.
type OrgAIContent struct {
	Store bool `json:"store" doc:"false: never store the prompts and replies of LLM calls, in any project of the organization."`
}

// OrgAIContentOutput is the response of the organization content operations.
type OrgAIContentOutput struct {
	Body OrgAIContent
}

// PutOrgAIContentInput is the request of PUT /api/v1/orgs/{slug}/ai-content.
type PutOrgAIContentInput struct {
	OrgSlugInput
	Body struct {
		Store bool `json:"store" doc:"false never stores LLM call content in any project of the organization; true lets each project decide."`
	}
}

// AIContent serves the LLM content switches.
type AIContent struct {
	svc      AIContentService
	projects ProjectAuthorizer
	guard    *authz.Guard
	logger   *slog.Logger
}

// NewAIContent returns the content switch endpoints over svc; projects
// authorizes the project operations and guard the organization ones (nil
// refuses them with authz_unavailable).
func NewAIContent(svc AIContentService, projects ProjectAuthorizer, guard *authz.Guard, logger *slog.Logger) *AIContent {
	return &AIContent{svc: svc, projects: projects, guard: guard, logger: logger}
}

// Register mounts the operations. They declare the session scheme, so
// authn.Middleware must be installed on api before.
func (a *AIContent) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	how := "SDKs capture the prompts and replies of LLM calls only when turned on (off by default); the ingest edge then stores them only when the " +
		"project and its organization both allow it, and drops them before storage otherwise. Token, cost and timing rows are never affected. " +
		"The edge applies a change at once with Valkey, otherwise within the key cache TTL. Switching storing off (the project's or the organization's) also deletes the content already stored, in the background; switching it on stores only what arrives afterwards."
	notMember := " A project that does not exist or the user cannot view answers `not_found` (404); `authz_unavailable` (503) when permissions cannot be checked."
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-project-ai-content",
		Method:      http.MethodGet,
		Path:        ProjectAIContentPath,
		Summary:     "Get whether LLM call content is stored",
		Description: "Returns the project's and its organization's switches for storing LLM call content. " + how + " Needs `view` on the project." + notMember,
		Tags:        []string{server.TagProjects},
		Security:    security,
	}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), a.getProject)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "put-project-ai-content",
		Method:      http.MethodPut,
		Path:        ProjectAIContentPath,
		Summary:     "Set whether LLM call content is stored",
		Description: "Sets the project's switch for storing LLM call content. " + how + " Audited as `privacy_policy.updated`. " +
			"Needs `edit` on the project (project admins and editors; 403 `forbidden` for viewers)." + notMember,
		Tags:     []string{server.TagProjects},
		Security: security,
	}, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), a.putProject)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-org-ai-content",
		Method:      http.MethodGet,
		Path:        OrgAIContentPath,
		Summary:     "Get whether the organization stores LLM call content",
		Description: "Returns the organization's \"never store content\" switch, inverted. " + how + " Needs `view` on the organization.",
		Tags:        []string{server.TagOrganizations},
		Security:    security,
		Middlewares: huma.Middlewares{a.guard.RequireOrg(api, authz.OrgView)},
	}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), a.getOrg)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "put-org-ai-content",
		Method:      http.MethodPut,
		Path:        OrgAIContentPath,
		Summary:     "Set whether the organization stores LLM call content",
		Description: "Sets the organization's switch: false never stores LLM call content in any of its projects (zero data retention). " + how +
			" Audited as `org.updated`. Needs `manage` (owners and admins; 403 `forbidden` otherwise).",
		Tags:        []string{server.TagOrganizations},
		Security:    security,
		Middlewares: huma.Middlewares{a.guard.RequireOrg(api, authz.OrgManage)},
	}, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), a.putOrg)
}

func (a *AIContent) problem(ctx context.Context, op string, err error) error {
	if errors.Is(err, privacy.ErrNotFound) || errors.Is(err, privacy.ErrOrgNotFound) {
		return identity.Err(identity.CodeNotFound)
	}
	a.logger.ErrorContext(ctx, op, "error", err)
	return identity.Err(identity.CodeInternal)
}

func toProjectAIContent(c privacy.ContentPolicy) *ProjectAIContentOutput {
	return &ProjectAIContentOutput{Body: ProjectAIContent{Store: c.Project, OrgStore: c.Org, Stored: c.Stored()}}
}

func (a *AIContent) getProject(ctx context.Context, in *ProjectSlugInput) (*ProjectAIContentOutput, error) {
	t, _, err := authorizeProject(ctx, a.projects, a.logger, in.Slug, authz.ProjectView)
	if err != nil {
		return nil, err
	}
	c, err := a.svc.Content(ctx, t.ProjectID)
	if err != nil {
		return nil, a.problem(ctx, "get ai content", err)
	}
	return toProjectAIContent(c), nil
}

func (a *AIContent) putProject(ctx context.Context, in *PutProjectAIContentInput) (*ProjectAIContentOutput, error) {
	t, uid, err := authorizeProject(ctx, a.projects, a.logger, in.Slug, authz.ProjectEdit)
	if err != nil {
		return nil, err
	}
	c, err := a.svc.SetProjectContent(ctx, uid, t.ProjectID, in.Body.Store)
	if err != nil {
		return nil, a.problem(ctx, "put ai content", err)
	}
	return toProjectAIContent(c), nil
}

func (a *AIContent) getOrg(ctx context.Context, _ *OrgSlugInput) (*OrgAIContentOutput, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeNotFound)
	}
	store, err := a.svc.OrgContent(ctx, t.OrgID)
	if err != nil {
		return nil, a.problem(ctx, "get org ai content", err)
	}
	return &OrgAIContentOutput{Body: OrgAIContent{Store: store}}, nil
}

func (a *AIContent) putOrg(ctx context.Context, in *PutOrgAIContentInput) (*OrgAIContentOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeNotFound)
	}
	store, err := a.svc.SetOrgContent(ctx, uid, t.OrgID, in.Body.Store)
	if err != nil {
		return nil, a.problem(ctx, "put org ai content", err)
	}
	return &OrgAIContentOutput{Body: OrgAIContent{Store: store}}, nil
}
