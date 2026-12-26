package capture

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// ErrUnknownApp: no active app (of an active project) has the id.
var ErrUnknownApp = errors.New("capture: unknown app")

// App is an active app and the project it belongs to.
type App struct {
	ID          uuid.UUID
	Slug        string
	ProjectID   uuid.UUID
	ProjectSlug string
	OrgID       uuid.UUID
}

// Stored is the policy of an app. UpdatedAt and UpdatedBy are nil when the
// app has no stored row (the policy is Default).
type Stored struct {
	App       App
	Policy    Policy
	UpdatedAt *time.Time
	UpdatedBy *uuid.UUID
}

// Auditor records audit events; *audit.Recorder satisfies it. Record must
// write in the transaction audit.WithTx puts in the context.
type Auditor interface {
	Record(ctx context.Context, e audit.Event) error
}

// Service reads and replaces capture policies. It does not authorize:
// callers check the project permission (view to read, manage_capture to
// write) on the app's project first.
type Service struct {
	pool  *pgxpool.Pool
	audit Auditor
	limit int
}

// NewService returns a Service over pool, auditing changes with auditor.
// Policies may set a body cap up to DefaultMaxPayloadBytesLimit; WithLimit
// changes that.
func NewService(pool *pgxpool.Pool, auditor Auditor) *Service {
	return &Service{pool: pool, audit: auditor, limit: DefaultMaxPayloadBytesLimit}
}

// WithLimit sets the largest max_payload_bytes a policy may set (the
// operator's ingest.max_payload_bytes_limit). A non-positive n keeps the
// default.
func (s *Service) WithLimit(n int) *Service {
	if n > 0 {
		s.limit = n
	}
	return s
}

// Limit is the largest max_payload_bytes a policy may set.
func (s *Service) Limit() int { return s.limit }

// App returns the active app with the id, or ErrUnknownApp.
func (s *Service) App(ctx context.Context, id uuid.UUID) (App, error) {
	return lookupApp(ctx, db.New(s.pool), id)
}

// Get returns the policy of app.
func (s *Service) Get(ctx context.Context, app App) (Stored, error) {
	row, err := db.New(s.pool).GetCapturePolicy(ctx, app.ID)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return Stored{App: app, Policy: Default()}, nil
	case err != nil:
		return Stored{}, fmt.Errorf("capture: get policy: %w", err)
	}
	return Stored{
		App:       app,
		Policy:    withSlowTraces(withResources(fromRow(row.Enabled, row.SampleRate, row.CaptureHeaders, row.CaptureRequestBody, row.CaptureResponseBody, row.MaxPayloadBytes), row.ResourcesEnabled, row.ResourcesMinIntervalS, row.ResourcesDisabled), row.KeepSlowTraces, row.SlowTraceMs),
		UpdatedAt: &row.UpdatedAt,
		UpdatedBy: row.UpdatedBy,
	}, nil
}

// Put replaces the policy of app with pol on behalf of actor and audits
// capture_policy.updated in the same transaction. Edges serve the change on
// heartbeat within one resolver cache TTL.
func (s *Service) Put(ctx context.Context, actor uuid.UUID, app App, pol Policy) (Stored, error) {
	if err := pol.Validate(s.limit); err != nil {
		return Stored{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Stored{}, fmt.Errorf("capture: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	// Re-read the app inside the transaction so a policy is never written
	// for an app deleted since the caller looked it up.
	if app, err = lookupApp(ctx, q, app.ID); err != nil {
		return Stored{}, err
	}
	var maxBytes *int32
	if pol.MaxPayloadBytes != nil {
		v := int32(*pol.MaxPayloadBytes) //nolint:gosec // Validate bounds it to s.limit; config bounds that to ingest.max_body_bytes.
		maxBytes = &v
	}
	var slowMs *int32
	if pol.SlowTraceMs != nil {
		v := int32(*pol.SlowTraceMs) //nolint:gosec // Validate bounds it to 1000..600000.
		slowMs = &v
	}
	prev, err := q.GetCapturePolicy(ctx, app.ID)
	var previous any
	switch {
	case err == nil:
		previous = policyValues(withSlowTraces(withResources(fromRow(prev.Enabled, prev.SampleRate, prev.CaptureHeaders, prev.CaptureRequestBody, prev.CaptureResponseBody, prev.MaxPayloadBytes), prev.ResourcesEnabled, prev.ResourcesMinIntervalS, prev.ResourcesDisabled), prev.KeepSlowTraces, prev.SlowTraceMs))
	case errors.Is(err, pgx.ErrNoRows):
		previous = policyValues(Default())
	default:
		return Stored{}, fmt.Errorf("capture: get policy: %w", err)
	}
	row, err := q.UpsertCapturePolicy(ctx, db.UpsertCapturePolicyParams{
		AppID:                 app.ID,
		Enabled:               pol.Enabled,
		SampleRate:            pol.SampleRate,
		CaptureHeaders:        pol.CaptureHeaders,
		CaptureRequestBody:    pol.CaptureRequestBody,
		CaptureResponseBody:   pol.CaptureResponseBody,
		MaxPayloadBytes:       maxBytes,
		UpdatedBy:             &actor,
		ResourcesEnabled:      pol.Resources.Enabled,
		ResourcesMinIntervalS: int32(max(pol.Resources.MinIntervalS, ResourcesMinIntervalS)), //nolint:gosec // Validate bounds it to 15..600.
		ResourcesDisabled:     pol.Resources.Disabled.Names(),
		KeepSlowTraces:        pol.KeepSlowTraces,
		SlowTraceMs:           slowMs,
	})
	if err != nil {
		return Stored{}, fmt.Errorf("capture: upsert policy: %w", err)
	}
	saved := withSlowTraces(withResources(fromRow(row.Enabled, row.SampleRate, row.CaptureHeaders, row.CaptureRequestBody, row.CaptureResponseBody, row.MaxPayloadBytes), row.ResourcesEnabled, row.ResourcesMinIntervalS, row.ResourcesDisabled), row.KeepSlowTraces, row.SlowTraceMs)
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:    &actor,
		Actor:   &actor,
		Kind:    audit.CapturePolicyUpdated,
		Org:     &app.OrgID,
		Project: &app.ProjectID,
		Target:  audit.Target{Type: "app", ID: app.ID.String(), Label: app.Slug},
		Changes: &audit.Changes{Previous: previous, Next: policyValues(saved)},
		Meta:    policyMeta(app, saved),
	}); err != nil {
		return Stored{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Stored{}, fmt.Errorf("capture: commit: %w", err)
	}
	return Stored{App: app, Policy: saved, UpdatedAt: &row.UpdatedAt, UpdatedBy: row.UpdatedBy}, nil
}

// Metadata is the latest metadata report of an app in one environment: the
// framework and versions its SDK runs with and the effective SDK config.
type Metadata struct {
	Environment      string
	Framework        string
	FrameworkVersion string
	RuntimeVersion   string
	SdkVersion       string
	Config           map[string]any
	ReceivedAt       time.Time
}

// Metadata returns the latest metadata report of app per environment,
// sorted by environment; empty when its SDKs never sent one.
func (s *Service) Metadata(ctx context.Context, app App) ([]Metadata, error) {
	rows, err := db.New(s.pool).ListAppMetadata(ctx, app.ID)
	if err != nil {
		return nil, fmt.Errorf("capture: list metadata: %w", err)
	}
	out := make([]Metadata, 0, len(rows))
	for _, r := range rows {
		cfg := map[string]any{}
		if len(r.Config) > 0 {
			dec := json.NewDecoder(bytes.NewReader(r.Config))
			dec.UseNumber() // keep config numbers exactly as stored
			if err := dec.Decode(&cfg); err != nil {
				return nil, fmt.Errorf("capture: decode metadata config: %w", err)
			}
		}
		out = append(out, Metadata{
			Environment:      r.Environment,
			Framework:        r.Framework,
			FrameworkVersion: r.FrameworkVersion,
			RuntimeVersion:   r.RuntimeVersion,
			SdkVersion:       r.SdkVersion,
			Config:           cfg,
			ReceivedAt:       r.ReceivedAt.UTC(),
		})
	}
	return out, nil
}

func lookupApp(ctx context.Context, q *db.Queries, id uuid.UUID) (App, error) {
	row, err := q.GetCaptureApp(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return App{}, ErrUnknownApp
	}
	if err != nil {
		return App{}, fmt.Errorf("capture: get app: %w", err)
	}
	return App{ID: row.ID, Slug: row.Slug, ProjectID: row.ProjectID, ProjectSlug: row.ProjectSlug, OrgID: row.OrgID}, nil
}

func fromRow(enabled bool, rate float64, headers, reqBody, respBody bool, maxBytes *int32) Policy {
	p := Policy{Enabled: enabled, SampleRate: rate, CaptureHeaders: headers, CaptureRequestBody: reqBody, CaptureResponseBody: respBody}
	if maxBytes != nil {
		v := int(*maxBytes)
		p.MaxPayloadBytes = &v
	}
	return p
}

// withResources sets the resources part of a stored policy. Unknown stored
// collector names (from a newer release) are ignored, and an interval
// outside the bounds is pulled back into them.
func withResources(p Policy, enabled bool, minInterval int32, disabled []string) Policy {
	var set CollectorSet
	for _, n := range disabled {
		if c, bad := ParseCollectors([]string{n}); bad == "" {
			set |= c
		}
	}
	p.Resources = ResourcesPolicy{
		Enabled:      enabled,
		MinIntervalS: min(max(int(minInterval), ResourcesMinIntervalS), ResourcesMaxIntervalS),
		Disabled:     set,
	}
	return p
}

// withSlowTraces sets the slow-trace part of a stored policy.
func withSlowTraces(p Policy, keep bool, ms *int32) Policy {
	p.KeepSlowTraces = keep
	if ms != nil {
		v := int(*ms)
		p.SlowTraceMs = &v
	}
	return p
}

// policyValues is a policy as audit changes record it.
func policyValues(p Policy) map[string]any {
	m := map[string]any{
		"enabled":               p.Enabled,
		"sample_rate":           p.SampleRate,
		"capture_headers":       p.CaptureHeaders,
		"capture_request_body":  p.CaptureRequestBody,
		"capture_response_body": p.CaptureResponseBody,
		"max_payload_bytes":     nil,
		"resources": map[string]any{
			"enabled":             p.Resources.Enabled,
			"min_interval_s":      p.Resources.MinIntervalS,
			"disabled_collectors": p.Resources.Disabled.Names(),
		},
		"keep_slow_traces": p.KeepSlowTraces,
		"slow_trace_ms":    nil,
	}
	if p.MaxPayloadBytes != nil {
		m["max_payload_bytes"] = *p.MaxPayloadBytes
	}
	if p.SlowTraceMs != nil {
		m["slow_trace_ms"] = *p.SlowTraceMs
	}
	return m
}

// policyMeta is the audit metadata of a policy change: the new values.
func policyMeta(app App, p Policy) map[string]any {
	m := map[string]any{
		"org_id":                app.OrgID.String(),
		"project_id":            app.ProjectID.String(),
		"project_slug":          app.ProjectSlug,
		"app_id":                app.ID.String(),
		"app_slug":              app.Slug,
		"enabled":               p.Enabled,
		"sample_rate":           p.SampleRate,
		"capture_headers":       p.CaptureHeaders,
		"capture_request_body":  p.CaptureRequestBody,
		"capture_response_body": p.CaptureResponseBody,
		"max_payload_bytes":     nil,
	}
	if p.MaxPayloadBytes != nil {
		m["max_payload_bytes"] = *p.MaxPayloadBytes
	}
	return m
}
