package api

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/projects"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
)

// IngestQuotasPath is the project ingest quotas endpoint.
const IngestQuotasPath = ProjectPath + "/ingest-quotas"

// IngestQuotaService reads and replaces a project's own ingest limits;
// *projects.Service satisfies it.
type IngestQuotaService interface {
	IngestQuotas(ctx context.Context, id uuid.UUID) (projects.IngestQuotas, error)
	SetIngestQuotas(ctx context.Context, user, id uuid.UUID, q projects.IngestQuotas) (projects.IngestQuotas, error)
}

// IngestQuotaSettings is the install's side of project ingest quotas.
type IngestQuotaSettings struct {
	// Defaults are ingest.quota.*, the limits of a project that sets none.
	Defaults config.QuotaConfig
	// MinRecordsPerMinute and MinBytesPerDay are the smallest limits a
	// project may set other than 0 (ingest.max_records_per_request and
	// ingest.max_body_bytes): a limit must admit one full batch.
	MinRecordsPerMinute, MinBytesPerDay int64
	// Enforced: the install enforces quotas (it has Valkey).
	Enforced bool
}

// IngestQuotaSettingsFrom derives the settings from the configuration.
func IngestQuotaSettingsFrom(cfg *config.Config) IngestQuotaSettings {
	return IngestQuotaSettings{
		Defaults:            cfg.Ingest.Quota,
		MinRecordsPerMinute: int64(cfg.Ingest.MaxRecordsPerRequest),
		MinBytesPerDay:      cfg.Ingest.MaxBodyBytes,
		Enforced:            cfg.Valkey.Enabled(),
	}
}

// IngestQuotaValues is one set of ingest limits; 0 means unlimited.
type IngestQuotaValues struct {
	RecordsPerMinute int64 `json:"records_per_minute" doc:"Records (requests, logs, spans, deploys) accepted per minute; 0 means unlimited."`
	BytesPerDay      int64 `json:"bytes_per_day" doc:"Decompressed ingest body bytes accepted per day; 0 means unlimited."`
}

// ProjectIngestQuotas is a project's ingest limits.
type ProjectIngestQuotas struct {
	RecordsPerMinute *int64            `json:"records_per_minute" required:"true" nullable:"true" doc:"The project's own records-per-minute limit; null uses the install default, 0 means unlimited."`
	BytesPerDay      *int64            `json:"bytes_per_day" required:"true" nullable:"true" doc:"The project's own bytes-per-day limit; null uses the install default, 0 means unlimited."`
	Defaults         IngestQuotaValues `json:"defaults" doc:"The install defaults (ingest.quota.*)."`
	Effective        IngestQuotaValues `json:"effective" doc:"The limits that apply: the project's own where set, else the defaults."`
	Enforced         bool              `json:"enforced" doc:"Whether the install enforces ingest quotas; false without Valkey, where no limit applies."`
}

// IngestQuotasOutput is the response of the ingest quotas operations.
type IngestQuotasOutput struct {
	Body ProjectIngestQuotas
}

// PutIngestQuotasInput is the request of PUT
// /api/v1/projects/{slug}/ingest-quotas.
type PutIngestQuotasInput struct {
	ProjectSlugInput
	Body struct {
		RecordsPerMinute *int64 `json:"records_per_minute,omitempty" nullable:"true" minimum:"0" maximum:"2147483647" doc:"Records accepted per minute: 0 for unlimited, otherwise at least ingest.max_records_per_request. Null or omitted uses the install default."`
		BytesPerDay      *int64 `json:"bytes_per_day,omitempty" nullable:"true" minimum:"0" doc:"Decompressed body bytes accepted per day: 0 for unlimited, otherwise at least ingest.max_body_bytes. Null or omitted uses the install default."`
	}
}

// IngestQuotaEndpoints serves the project ingest quotas endpoints.
type IngestQuotaEndpoints struct {
	svc      IngestQuotaService
	authz    ProjectAuthorizer
	settings IngestQuotaSettings
	logger   *slog.Logger
}

// NewIngestQuotas returns the ingest quotas endpoints over svc, authorized
// by guard (nil refuses every request with authz_unavailable).
func NewIngestQuotas(svc IngestQuotaService, guard ProjectAuthorizer, settings IngestQuotaSettings, logger *slog.Logger) *IngestQuotaEndpoints {
	return &IngestQuotaEndpoints{svc: svc, authz: guard, settings: settings, logger: logger}
}

// Register mounts the ingest quotas operations. They declare the session
// scheme, so authn.Middleware must be installed on api before.
func (p *IngestQuotaEndpoints) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	tags := []string{server.TagProjects}
	notMember := "A project that does not exist or the user cannot view answers `not_found` (404), so the cases cannot be told apart; `authz_unavailable` (503) when permissions cannot be checked."
	how := "Ingest quotas are abuse limits, not billing caps: past one the ingest edge answers 429 `quota_exceeded` with Retry-After. Each is a token bucket in Valkey shared by every edge replica. " +
		"A project's own limit replaces the install default (ingest.quota.*); 0 lifts that limit for the project. Edges pick a change up at once with Valkey, otherwise within the key cache TTL (`ingest.key_cache_ttl`)."

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-ingest-quotas",
		Method:      http.MethodGet,
		Path:        IngestQuotasPath,
		Summary:     "Get a project's ingest quotas",
		Description: "Returns the project's own ingest limits, the install defaults and the limits that apply. " + how +
			" Needs `view` on the project (any project role). " + notMember,
		Tags:     tags,
		Security: security,
	}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), p.get)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "put-ingest-quotas",
		Method:      http.MethodPut,
		Path:        IngestQuotasPath,
		Summary:     "Replace a project's ingest quotas",
		Description: "Replaces the project's own ingest limits; a limit left out or null goes back to the install default. " + how +
			" A limit other than 0 below one full batch (ingest.max_records_per_request records, ingest.max_body_bytes bytes) answers `invalid_request`. A change emits `project.updated` with the previous and next limits. " +
			"Needs `delete` on the project (project admins, organization owners and admins; 403 `forbidden` for editors and viewers). " + notMember,
		Tags:     tags,
		Security: security,
	}, identity.CodeInvalidRequest, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), p.put)
}

// toIngestQuotas is q with the install's defaults and the limits that apply.
func (p *IngestQuotaEndpoints) toIngestQuotas(q projects.IngestQuotas) ProjectIngestQuotas {
	eff := p.settings.Defaults.ForProject(q.RecordsPerMinute, q.BytesPerDay)
	return ProjectIngestQuotas{
		RecordsPerMinute: q.RecordsPerMinute,
		BytesPerDay:      q.BytesPerDay,
		Defaults:         IngestQuotaValues{RecordsPerMinute: p.settings.Defaults.RecordsPerMinute, BytesPerDay: p.settings.Defaults.BytesPerDay},
		Effective:        IngestQuotaValues{RecordsPerMinute: eff.RecordsPerMinute, BytesPerDay: eff.BytesPerDay},
		Enforced:         p.settings.Enforced,
	}
}

// checkQuota refuses a limit other than 0 below min.
func checkQuota(field string, v *int64, minimum int64) error {
	if v == nil || *v == 0 || *v >= minimum {
		return nil
	}
	pr := identity.Err(identity.CodeInvalidRequest)
	pr.Detail = fmt.Sprintf("%s: must be 0 (unlimited) or at least %d", field, minimum)
	return pr
}

func (p *IngestQuotaEndpoints) problem(ctx context.Context, op string, err error) error {
	switch {
	case errors.Is(err, projects.ErrNotFound):
		return identity.Err(identity.CodeNotFound)
	case errors.Is(err, projects.ErrInvalid):
		return identity.Err(identity.CodeInvalidRequest)
	default:
		p.logger.ErrorContext(ctx, op, "error", err)
		return identity.Err(identity.CodeInternal)
	}
}

func (p *IngestQuotaEndpoints) get(ctx context.Context, in *ProjectSlugInput) (*IngestQuotasOutput, error) {
	t, _, err := authorizeProject(ctx, p.authz, p.logger, in.Slug, authz.ProjectView)
	if err != nil {
		return nil, err
	}
	q, err := p.svc.IngestQuotas(ctx, t.ProjectID)
	if err != nil {
		return nil, p.problem(ctx, "get ingest quotas", err)
	}
	return &IngestQuotasOutput{Body: p.toIngestQuotas(q)}, nil
}

func (p *IngestQuotaEndpoints) put(ctx context.Context, in *PutIngestQuotasInput) (*IngestQuotasOutput, error) {
	t, uid, err := authorizeProject(ctx, p.authz, p.logger, in.Slug, authz.ProjectDelete)
	if err != nil {
		return nil, err
	}
	if err := checkQuota("records_per_minute", in.Body.RecordsPerMinute, p.settings.MinRecordsPerMinute); err != nil {
		return nil, err
	}
	if err := checkQuota("bytes_per_day", in.Body.BytesPerDay, p.settings.MinBytesPerDay); err != nil {
		return nil, err
	}
	q, err := p.svc.SetIngestQuotas(ctx, uid, t.ProjectID, projects.IngestQuotas{RecordsPerMinute: in.Body.RecordsPerMinute, BytesPerDay: in.Body.BytesPerDay})
	if err != nil {
		return nil, p.problem(ctx, "put ingest quotas", err)
	}
	return &IngestQuotasOutput{Body: p.toIngestQuotas(q)}, nil
}
