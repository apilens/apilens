package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/capture"
	"github.com/apilens/apilens/internal/controlplane/logpolicy"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// LogPolicyPath is an app's application log policy endpoint.
const LogPolicyPath = server.APIPrefix + "/apps/{id}/log-policy"

// LogPolicyService reads and replaces log policies; *logpolicy.Service
// satisfies it.
type LogPolicyService interface {
	App(ctx context.Context, id uuid.UUID) (capture.App, error)
	Get(ctx context.Context, app capture.App) (logpolicy.Stored, error)
	Put(ctx context.Context, actor uuid.UUID, app capture.App, pol logpolicy.Policy) (logpolicy.Stored, error)
}

// LogDropRule drops the lines it matches that are below ERROR. It never
// matches an ERROR or CRITICAL line.
type LogDropRule struct {
	Kind     string `json:"kind" enum:"logger,message_exact,message_glob" doc:"logger drops the lines of the logger with that name or its children (urllib3 also drops urllib3.connectionpool); message_exact drops lines whose whole message equals the pattern; message_glob does the same where * matches any run of characters and every other character is literal. Matching is case-sensitive, and messages are matched as stored, after redaction."`
	Pattern  string `json:"pattern" minLength:"1" maxLength:"256" doc:"The logger name or the message (glob) to match."`
	MaxLevel string `json:"max_level,omitempty" enum:",TRACE,DEBUG,INFO,WARNING" doc:"Limits the rule to lines at or below this level; empty applies it to every level below ERROR. A rule scoped to ERROR or above answers invalid_request."`
}

// LogPolicy is the application log policy of an app: what ingest stores of
// its logs.
type LogPolicy struct {
	AppID     string        `json:"app_id" format:"uuid" doc:"The app's id."`
	App       string        `json:"app" doc:"The app's slug."`
	Project   string        `json:"project" doc:"The slug of the app's project."`
	MinLevel  string        `json:"min_level" enum:",TRACE,DEBUG,INFO,WARNING,ERROR" doc:"The lowest level stored; lines below it are dropped at ingest. Empty stores every level. ERROR and above are always stored."`
	Drops     []LogDropRule `json:"drops" doc:"Rules that drop matching lines below ERROR at ingest; at most 50. Dropped lines are counted by level like those below the minimum."`
	UpdatedAt *time.Time    `json:"updated_at" required:"true" nullable:"true" doc:"When the policy was last saved; null if it never was (the app stores every line)."`
	UpdatedBy *string       `json:"updated_by" required:"true" nullable:"true" format:"uuid" doc:"The user who last saved the policy; null if it never was saved or that user is gone."`
}

// LogPolicyOutput is the response of the log policy operations.
type LogPolicyOutput struct {
	Body LogPolicy
}

// PutLogPolicyInput is the request of PUT /api/v1/apps/{id}/log-policy.
type PutLogPolicyInput struct {
	CaptureAppInput
	Body struct {
		MinLevel string        `json:"min_level" maxLength:"16" doc:"The lowest level to store: TRACE, DEBUG, INFO, WARNING or ERROR; empty stores every level. CRITICAL, or any level above ERROR, answers invalid_request because ERROR and above are always stored."`
		Drops    []LogDropRule `json:"drops,omitempty" maxItems:"50" doc:"The drop rules; the list replaces the stored one, so send every rule to keep. Omitted or empty removes them all."`
	}
}

// LogPolicies serves the log policy endpoints.
type LogPolicies struct {
	svc    LogPolicyService
	authz  ProjectAuthorizer
	logger *slog.Logger
}

// NewLogPolicies returns the log policy endpoints over svc, authorized by
// guard (nil refuses every request with authz_unavailable).
func NewLogPolicies(svc LogPolicyService, guard ProjectAuthorizer, logger *slog.Logger) *LogPolicies {
	return &LogPolicies{svc: svc, authz: guard, logger: logger}
}

// Register mounts the log policy operations. They declare the session
// scheme, so authn.Middleware must be installed on api before.
func (l *LogPolicies) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	tags := []string{server.TagProjects}
	how := "An app without a saved policy stores every line. " +
		"Edges pick a change up within the app cache TTL (`ingest.app_cache_ttl`, 60 s by default). " +
		"Lines dropped by the policy are counted per app, day and level in the ingest usage counters. " +
		"An unknown app, or one in a project the caller cannot view, answers 404 `not_found`, so the cases cannot be told apart."

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-log-policy",
		Method:      http.MethodGet,
		Path:        LogPolicyPath,
		Summary:     "Get an app's log policy",
		Description: "Returns the application log policy of the app. Needs `view` on its project (any member, including viewers). " + how,
		Tags:        tags,
		Security:    security,
	}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), l.get)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "put-log-policy",
		Method:      http.MethodPut,
		Path:        LogPolicyPath,
		Summary:     "Replace an app's log policy",
		Description: "Replaces the application log policy of the app. Needs `manage_capture` on its project (project admins, organization owners and admins; 403 `forbidden` for other members). " +
			"A `min_level` above ERROR, or a drop rule that is empty, too long, of an unknown kind or scoped to ERROR or above, answers `invalid_request`. Audited as `log_policy.updated`. " + how,
		Tags:     tags,
		Security: security,
	}, identity.CodeInvalidRequest, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), l.put)
}

// authorize resolves the app and checks permission on its project.
func (l *LogPolicies) authorize(ctx context.Context, p authn.Principal, id string, permission authz.Permission) (capture.App, error) {
	appID, err := uuid.Parse(id)
	if err != nil {
		return capture.App{}, identity.Err(identity.CodeNotFound)
	}
	app, err := l.svc.App(ctx, appID)
	if err != nil {
		return capture.App{}, l.problem(ctx, "resolve app", err)
	}
	if l.authz == nil {
		return capture.App{}, identity.ErrRetryAfter(identity.CodeAuthzUnavailable, time.Second)
	}
	t, err := l.authz.AuthorizeProject(ctx, p, app.ProjectSlug, permission)
	switch {
	case err == nil && t.ProjectID == app.ProjectID:
		return app, nil
	case err == nil, errors.Is(err, authz.ErrNoResource):
		return capture.App{}, identity.Err(identity.CodeNotFound)
	case errors.Is(err, authz.ErrForbidden):
		return capture.App{}, identity.Err(identity.CodeForbidden)
	case errors.Is(err, authz.ErrUnavailable):
		return capture.App{}, identity.ErrRetryAfter(identity.CodeAuthzUnavailable, time.Second)
	default:
		l.logger.ErrorContext(ctx, "authorize log policy", "error", err)
		return capture.App{}, identity.Err(identity.CodeInternal)
	}
}

// problem maps an error of logpolicy.Service to a problem.
func (l *LogPolicies) problem(ctx context.Context, op string, err error) error {
	var invalid *logpolicy.InvalidError
	switch {
	case errors.As(err, &invalid):
		pr := identity.Err(identity.CodeInvalidRequest)
		pr.Detail = invalid.Error()
		return pr
	case errors.Is(err, capture.ErrUnknownApp):
		return identity.Err(identity.CodeNotFound)
	default:
		l.logger.ErrorContext(ctx, op, "error", err)
		return identity.Err(identity.CodeInternal)
	}
}

func toLogPolicy(s logpolicy.Stored) LogPolicy {
	out := LogPolicy{AppID: s.App.ID.String(), App: s.App.Slug, Project: s.App.ProjectSlug, MinLevel: s.Policy.MinLevel, Drops: make([]LogDropRule, 0, len(s.Policy.Rules))}
	for _, r := range s.Policy.Rules {
		out.Drops = append(out.Drops, LogDropRule(r))
	}
	if s.UpdatedAt != nil {
		t := s.UpdatedAt.UTC()
		out.UpdatedAt = &t
	}
	if s.UpdatedBy != nil {
		u := s.UpdatedBy.String()
		out.UpdatedBy = &u
	}
	return out
}

func (l *LogPolicies) get(ctx context.Context, in *CaptureAppInput) (*LogPolicyOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	app, err := l.authorize(ctx, p, in.ID, authz.ProjectView)
	if err != nil {
		return nil, err
	}
	s, err := l.svc.Get(ctx, app)
	if err != nil {
		return nil, l.problem(ctx, "get log policy", err)
	}
	return &LogPolicyOutput{Body: toLogPolicy(s)}, nil
}

func (l *LogPolicies) put(ctx context.Context, in *PutLogPolicyInput) (*LogPolicyOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	p, _ := authn.FromContext(ctx)
	app, err := l.authorize(ctx, p, in.ID, authz.ProjectManageCapture)
	if err != nil {
		return nil, err
	}
	pol := logpolicy.Policy{MinLevel: in.Body.MinLevel}
	for _, r := range in.Body.Drops {
		pol.Rules = append(pol.Rules, logpolicy.Rule(r))
	}
	s, err := l.svc.Put(ctx, uid, app, pol)
	if err != nil {
		return nil, l.problem(ctx, "put log policy", err)
	}
	return &LogPolicyOutput{Body: toLogPolicy(s)}, nil
}
