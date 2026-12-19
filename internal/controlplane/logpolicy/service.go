package logpolicy

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/capture"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity/audit"
)

// Stored is the policy of an app. UpdatedAt and UpdatedBy are nil when the
// app has no stored row (it stores every line).
type Stored struct {
	App       capture.App
	Policy    Policy
	UpdatedAt *time.Time
	UpdatedBy *uuid.UUID
}

// Auditor records audit events; *audit.Recorder satisfies it. Record must
// write in the transaction audit.WithTx puts in the context.
type Auditor interface {
	Record(ctx context.Context, e audit.Event) error
}

// Service reads and replaces log policies. It does not authorize: callers
// check the project permission (view to read, manage_capture to write) on
// the app's project first.
type Service struct {
	pool  *pgxpool.Pool
	audit Auditor
}

// NewService returns a Service over pool, auditing changes with auditor.
func NewService(pool *pgxpool.Pool, auditor Auditor) *Service {
	return &Service{pool: pool, audit: auditor}
}

// App returns the active app with the id, or capture.ErrUnknownApp.
func (s *Service) App(ctx context.Context, id uuid.UUID) (capture.App, error) {
	return lookupApp(ctx, db.New(s.pool), id)
}

func lookupApp(ctx context.Context, q *db.Queries, id uuid.UUID) (capture.App, error) {
	row, err := q.GetCaptureApp(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return capture.App{}, capture.ErrUnknownApp
	}
	if err != nil {
		return capture.App{}, fmt.Errorf("logpolicy: get app: %w", err)
	}
	return capture.App{ID: row.ID, Slug: row.Slug, ProjectID: row.ProjectID, ProjectSlug: row.ProjectSlug, OrgID: row.OrgID}, nil
}

// Get returns the policy of app.
func (s *Service) Get(ctx context.Context, app capture.App) (Stored, error) {
	row, err := db.New(s.pool).GetLogPolicy(ctx, app.ID)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return Stored{App: app}, nil
	case err != nil:
		return Stored{}, fmt.Errorf("logpolicy: get policy: %w", err)
	}
	pol, err := Decode(row.MinLevel, row.Drops)
	if err != nil {
		return Stored{}, err
	}
	return Stored{App: app, Policy: pol, UpdatedAt: &row.UpdatedAt, UpdatedBy: row.UpdatedBy}, nil
}

// Put replaces the policy of app with pol on behalf of actor and audits
// log_policy.updated in the same transaction. Edges serve the change within
// one resolver cache TTL.
func (s *Service) Put(ctx context.Context, actor uuid.UUID, app capture.App, pol Policy) (Stored, error) {
	if err := pol.Validate(); err != nil {
		return Stored{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Stored{}, fmt.Errorf("logpolicy: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	// Re-read the app inside the transaction so a policy is never written
	// for an app deleted since the caller looked it up.
	if app, err = lookupApp(ctx, q, app.ID); err != nil {
		return Stored{}, err
	}
	var previous Policy
	switch prev, err := q.GetLogPolicy(ctx, app.ID); {
	case err == nil:
		if previous, err = Decode(prev.MinLevel, prev.Drops); err != nil {
			// Unreadable stored rules are being replaced; audit the level only.
			previous = Policy{MinLevel: prev.MinLevel}
		}
	case errors.Is(err, pgx.ErrNoRows):
	default:
		return Stored{}, fmt.Errorf("logpolicy: get policy: %w", err)
	}
	saved, err := q.UpsertLogPolicy(ctx, db.UpsertLogPolicyParams{AppID: app.ID, MinLevel: pol.MinLevel, Drops: encodeRules(pol.Rules), UpdatedBy: &actor})
	if err != nil {
		return Stored{}, fmt.Errorf("logpolicy: upsert: %w", err)
	}
	savedPol, err := Decode(saved.MinLevel, saved.Drops)
	if err != nil {
		return Stored{}, err
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:    &actor,
		Actor:   &actor,
		Kind:    audit.LogPolicyUpdated,
		Org:     &app.OrgID,
		Project: &app.ProjectID,
		Target:  audit.Target{Type: "app", ID: app.ID.String(), Label: app.Slug},
		Changes: &audit.Changes{Previous: map[string]any{"min_level": previous.MinLevel, "drops": rulesOrEmpty(previous.Rules)}, Next: map[string]any{"min_level": saved.MinLevel, "drops": rulesOrEmpty(savedPol.Rules)}},
		Meta: map[string]any{
			"org_id":       app.OrgID.String(),
			"project_id":   app.ProjectID.String(),
			"project_slug": app.ProjectSlug,
			"app_id":       app.ID.String(),
			"app_slug":     app.Slug,
			"min_level":    saved.MinLevel,
			"drop_rules":   len(savedPol.Rules),
		},
	}); err != nil {
		return Stored{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Stored{}, fmt.Errorf("logpolicy: commit: %w", err)
	}
	return Stored{App: app, Policy: savedPol, UpdatedAt: &saved.UpdatedAt, UpdatedBy: saved.UpdatedBy}, nil
}

func rulesOrEmpty(rules []Rule) []Rule {
	if rules == nil {
		return []Rule{}
	}
	return rules
}
