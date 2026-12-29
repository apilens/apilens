package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// InboundFiltersPath is the project inbound filters endpoint.
const InboundFiltersPath = ProjectPath + "/inbound-filters"

// InboundFilterService reads and replaces inbound filters;
// *inboundfilters.Service satisfies it.
type InboundFilterService interface {
	Get(ctx context.Context, projectID uuid.UUID) (inboundfilters.Stored, error)
	Put(ctx context.Context, user, projectID uuid.UUID, f inboundfilters.Filters) (inboundfilters.Stored, error)
}

// FilteredCounts is how many request records each filter dropped over the
// last days.
type FilteredCounts struct {
	Days         int   `json:"days" doc:"UTC days covered, today included."`
	HealthChecks int64 `json:"health_checks" doc:"Records dropped as health checks."`
	Bots         int64 `json:"bots" doc:"Records dropped as bots or uptime monitors."`
	Localhost    int64 `json:"localhost" doc:"Records dropped as coming from a loopback address."`
	Paths        int64 `json:"paths" doc:"Records dropped by a custom path pattern."`
	IPs          int64 `json:"ips" doc:"Records dropped by a custom IP address or range."`
}

// InboundFilters is the inbound filters of a project.
type InboundFilters struct {
	HealthChecks bool            `json:"health_checks" doc:"Drop requests to /health, /healthz, /healthcheck, /health-check, /ready, /readyz, /live, /livez, /ping and /status (the whole path, case-insensitive, with or without a trailing slash)."`
	Bots         bool            `json:"bots" doc:"Drop requests whose user agent is a search engine crawler or an uptime monitor (Googlebot, Bingbot, crawler, spider, bot/, UptimeRobot, Pingdom, StatusCake, Better Uptime, Datadog Synthetics). Headless browsers are not bots."`
	Localhost    bool            `json:"localhost" doc:"Drop requests from a loopback client IP (127.0.0.0/8 or ::1)."`
	Paths        []string        `json:"paths" doc:"Path glob patterns: '*' matches within one segment, '**' across segments; the whole path must match."`
	IPs          []string        `json:"ips" doc:"Client IP addresses or CIDR ranges, in canonical form."`
	UpdatedAt    *time.Time      `json:"updated_at" required:"true" nullable:"true" doc:"When the filters were last saved; null if they never were (the defaults apply)."`
	UpdatedBy    *string         `json:"updated_by" required:"true" nullable:"true" format:"uuid" doc:"The user who last saved the filters; null if they never were saved or that user is gone."`
	Filtered     *FilteredCounts `json:"filtered" required:"true" doc:"Records dropped by each filter over the last 7 UTC days, summed over the project's apps; null when the install keeps no ingest counters (no Valkey)."`
}

// InboundFiltersOutput is the response of the inbound filters operations.
type InboundFiltersOutput struct {
	Body InboundFilters
}

// PutInboundFiltersInput is the request of PUT
// /api/v1/projects/{slug}/inbound-filters.
type PutInboundFiltersInput struct {
	ProjectSlugInput
	Body struct {
		HealthChecks bool     `json:"health_checks" doc:"Drop health check requests."`
		Bots         bool     `json:"bots" doc:"Drop requests from bots and uptime monitors."`
		Localhost    bool     `json:"localhost" doc:"Drop requests from a loopback client IP."`
		Paths        []string `json:"paths,omitempty" maxItems:"50" doc:"Path glob patterns, each starting with '/' and at most 200 characters; omitted means none."`
		IPs          []string `json:"ips,omitempty" maxItems:"50" doc:"IP addresses or CIDR ranges; omitted means none."`
	}
}

// InboundFilterEndpoints serves the inbound filters endpoints.
type InboundFilterEndpoints struct {
	svc    InboundFilterService
	authz  ProjectAuthorizer
	logger *slog.Logger
}

// NewInboundFilters returns the inbound filters endpoints over svc,
// authorized by guard (nil refuses every request with authz_unavailable).
func NewInboundFilters(svc InboundFilterService, guard ProjectAuthorizer, logger *slog.Logger) *InboundFilterEndpoints {
	return &InboundFilterEndpoints{svc: svc, authz: guard, logger: logger}
}

// Register mounts the inbound filters operations. They declare the session
// scheme, so authn.Middleware must be installed on api before.
func (p *InboundFilterEndpoints) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	tags := []string{server.TagProjects}
	notMember := "A project that does not exist or the user cannot view answers `not_found` (404), so the cases cannot be told apart; `authz_unavailable` (503) when permissions cannot be checked."
	how := "The ingest edge drops the request records that match, before they are charged to the quota, stored or counted as accepted, and counts them per app as rejected with the reasons " +
		"`filtered_health_check`, `filtered_bot`, `filtered_localhost`, `filtered_path` and `filtered_ip` (see get-project-usage and get-app-ingest-stats). Spans and logs are never filtered. " +
		"A project that never saved filters drops health checks and bots. Edges pick a change up within the app cache TTL (`ingest.app_cache_ttl`, 60 s by default)."

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-inbound-filters",
		Method:      http.MethodGet,
		Path:        InboundFiltersPath,
		Summary:     "Get inbound filters",
		Description: "Returns the project's inbound filters and how many records each dropped over the last 7 days. " + how +
			" Needs `view` on the project (any project role). " + notMember,
		Tags:     tags,
		Security: security,
	}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), p.get)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "put-inbound-filters",
		Method:      http.MethodPut,
		Path:        InboundFiltersPath,
		Summary:     "Replace inbound filters",
		Description: "Replaces the project's inbound filters. " + how +
			" Entries are trimmed and deduplicated; a path that does not start with '/' or is longer than 200 characters, or an IP that is not an address or CIDR range, answers `invalid_request` with a detail naming it (`paths[1]: must start with /`). " +
			"Needs `edit` on the project (project admins and editors; 403 `forbidden` for viewers). " + notMember,
		Tags:     tags,
		Security: security,
	}, identity.CodeInvalidRequest, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), p.put)
}

func toInboundFilters(s inboundfilters.Stored) InboundFilters {
	out := InboundFilters{
		HealthChecks: s.Filters.HealthChecks,
		Bots:         s.Filters.Bots,
		Localhost:    s.Filters.Localhost,
		Paths:        nonNil(s.Filters.Paths),
		IPs:          nonNil(s.Filters.IPs),
	}
	if s.UpdatedAt != nil {
		t := s.UpdatedAt.UTC()
		out.UpdatedAt = &t
	}
	if s.UpdatedBy != nil {
		id := s.UpdatedBy.String()
		out.UpdatedBy = &id
	}
	if f := s.Filtered; f != nil {
		out.Filtered = &FilteredCounts{Days: f.Days, HealthChecks: f.HealthChecks, Bots: f.Bots, Localhost: f.Localhost, Paths: f.Paths, IPs: f.IPs}
	}
	return out
}

// problem maps an error of inboundfilters.Service to a problem.
func (p *InboundFilterEndpoints) problem(ctx context.Context, op string, err error) error {
	var invalid *inboundfilters.InvalidRuleError
	switch {
	case errors.As(err, &invalid):
		pr := identity.Err(identity.CodeInvalidRequest)
		pr.Detail = invalid.Error()
		return pr
	case errors.Is(err, inboundfilters.ErrNotFound):
		return identity.Err(identity.CodeNotFound)
	default:
		p.logger.ErrorContext(ctx, op, "error", err)
		return identity.Err(identity.CodeInternal)
	}
}

func (p *InboundFilterEndpoints) get(ctx context.Context, in *ProjectSlugInput) (*InboundFiltersOutput, error) {
	t, _, err := authorizeProject(ctx, p.authz, p.logger, in.Slug, authz.ProjectView)
	if err != nil {
		return nil, err
	}
	s, err := p.svc.Get(ctx, t.ProjectID)
	if err != nil {
		return nil, p.problem(ctx, "get inbound filters", err)
	}
	return &InboundFiltersOutput{Body: toInboundFilters(s)}, nil
}

func (p *InboundFilterEndpoints) put(ctx context.Context, in *PutInboundFiltersInput) (*InboundFiltersOutput, error) {
	t, uid, err := authorizeProject(ctx, p.authz, p.logger, in.Slug, authz.ProjectEdit)
	if err != nil {
		return nil, err
	}
	s, err := p.svc.Put(ctx, uid, t.ProjectID, inboundfilters.Filters{
		HealthChecks: in.Body.HealthChecks,
		Bots:         in.Body.Bots,
		Localhost:    in.Body.Localhost,
		Paths:        in.Body.Paths,
		IPs:          in.Body.IPs,
	})
	if err != nil {
		return nil, p.problem(ctx, "put inbound filters", err)
	}
	return &InboundFiltersOutput{Body: toInboundFilters(s)}, nil
}
