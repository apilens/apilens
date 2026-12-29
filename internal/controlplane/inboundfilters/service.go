package inboundfilters

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// ErrNotFound: no active project has the id (it was deleted after the caller
// authorized the request).
var ErrNotFound = errors.New("inbound filters: project not found")

// FilteredDays is how many UTC days, today included, the filtered counts
// cover.
const FilteredDays = 7

// Filtered is how many request records each filter dropped over
// FilteredDays, summed over the project's apps.
type Filtered struct {
	Days         int
	HealthChecks int64
	Bots         int64
	Localhost    int64
	Paths        int64
	IPs          int64
}

// Stored is the inbound filters of a project. UpdatedAt and UpdatedBy are nil
// when the project never saved any (the defaults apply); UpdatedBy is also
// nil once that user is gone. Filtered is nil when the install keeps no
// ingest counters or they could not be read.
type Stored struct {
	Filters   Filters
	UpdatedAt *time.Time
	UpdatedBy *uuid.UUID
	Filtered  *Filtered
}

// Counter reads the rejected records by reason of some apps over some UTC
// days; *ingest.ValkeyStats satisfies it.
type Counter interface {
	RejectedByReason(ctx context.Context, appIDs []uuid.UUID, days []time.Time) (map[string]int64, error)
}

// Auditor records audit events; *audit.Recorder satisfies it.
type Auditor interface {
	Record(ctx context.Context, e audit.Event) error
}

// Service reads and replaces inbound filters on behalf of signed-in users.
// It does not authorize: callers check the SpiceDB permission first with the
// authz guard (view to read, edit to change) and pass the project id it
// resolved.
type Service struct {
	pool    *pgxpool.Pool
	audit   Auditor // nil: changes are not audited
	counter Counter // nil: Filtered is always nil
	onSave  func(projectID uuid.UUID)
	logger  *slog.Logger
	now     func() time.Time
}

// NewService returns a Service over pool.
func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool, logger: slog.Default(), now: time.Now}
}

// WithAudit records inbound_filters.updated, in the transaction of the
// change, for every change.
func (s *Service) WithAudit(a Auditor) *Service {
	s.audit = a
	return s
}

// WithCounter makes Get and Put report what the filters dropped over the
// last FilteredDays.
func (s *Service) WithCounter(c Counter, logger *slog.Logger) *Service {
	s.counter = c
	if logger != nil {
		s.logger = logger
	}
	return s
}

// OnSave calls fn with the project after every saved change (to drop the
// cached filters of this process).
func (s *Service) OnSave(fn func(projectID uuid.UUID)) *Service {
	s.onSave = fn
	return s
}

// Get returns the filters of the project projectID.
func (s *Service) Get(ctx context.Context, projectID uuid.UUID) (Stored, error) {
	q := db.New(s.pool)
	p, err := q.GetActiveProject(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Stored{}, ErrNotFound
	}
	if err != nil {
		return Stored{}, fmt.Errorf("inbound filters: get project: %w", err)
	}
	out := Stored{Filters: Defaults()}
	row, err := q.GetInboundFilters(ctx, p.ID)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return Stored{}, fmt.Errorf("inbound filters: get: %w", err)
	default:
		out.Filters = fromRow(row)
		out.UpdatedAt, out.UpdatedBy = &row.UpdatedAt, row.UpdatedBy
	}
	out.Filtered = s.filtered(ctx, q, p.ID)
	return out, nil
}

// Put replaces the filters of the project projectID with f on behalf of
// user, after Normalize. Edges pick the change up within one app cache TTL.
func (s *Service) Put(ctx context.Context, user, projectID uuid.UUID, f Filters) (Stored, error) {
	f, err := f.Normalize()
	if err != nil {
		return Stored{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Stored{}, fmt.Errorf("inbound filters: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	p, err := q.LockActiveProject(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Stored{}, ErrNotFound
	}
	if err != nil {
		return Stored{}, fmt.Errorf("inbound filters: lock project: %w", err)
	}
	previous := Defaults()
	switch prev, err := q.GetInboundFilters(ctx, p.ID); {
	case err == nil:
		previous = fromRow(prev)
	case !errors.Is(err, pgx.ErrNoRows):
		return Stored{}, fmt.Errorf("inbound filters: get: %w", err)
	}
	row, err := q.UpsertInboundFilters(ctx, db.UpsertInboundFiltersParams{
		ProjectID: p.ID, HealthChecks: f.HealthChecks, Bots: f.Bots, Localhost: f.Localhost,
		Paths: f.Paths, Ips: f.IPs, UpdatedBy: &user,
	})
	if err != nil {
		return Stored{}, fmt.Errorf("inbound filters: upsert: %w", err)
	}
	next := Filters{HealthChecks: row.HealthChecks, Bots: row.Bots, Localhost: row.Localhost, Paths: orEmpty(row.Paths), IPs: orEmpty(row.Ips)}
	if changes := audit.Diff(values(previous), values(next)); changes != nil && s.audit != nil {
		if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
			User: &user, Actor: &user, Kind: audit.InboundFiltersUpdated,
			Org: &p.OrgID, Project: &p.ID, Target: audit.Target{Type: "project", ID: p.ID.String(), Label: p.Name},
			Changes: changes,
		}); err != nil {
			return Stored{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return Stored{}, fmt.Errorf("inbound filters: commit: %w", err)
	}
	if s.onSave != nil {
		s.onSave(p.ID)
	}
	return Stored{
		Filters:   next,
		UpdatedAt: &row.UpdatedAt,
		UpdatedBy: row.UpdatedBy,
		Filtered:  s.filtered(ctx, db.New(s.pool), p.ID),
	}, nil
}

// filtered sums the filter reasons of the project's apps over FilteredDays.
// Counters are observability: an outage is logged and answers nil.
func (s *Service) filtered(ctx context.Context, q *db.Queries, projectID uuid.UUID) *Filtered {
	if s.counter == nil {
		return nil
	}
	apps, err := q.ListProjectApps(ctx, projectID)
	if err != nil {
		s.logger.WarnContext(ctx, "inbound filters: list apps", "error", err)
		return nil
	}
	ids := make([]uuid.UUID, len(apps))
	for i, a := range apps {
		ids[i] = a.ID
	}
	today := s.now().UTC().Truncate(24 * time.Hour)
	days := make([]time.Time, FilteredDays)
	for i := range days {
		days[i] = today.AddDate(0, 0, i-FilteredDays+1)
	}
	by, err := s.counter.RejectedByReason(ctx, ids, days)
	if err != nil {
		s.logger.WarnContext(ctx, "inbound filters: counters unavailable", "error", err)
		return nil
	}
	return &Filtered{
		Days:         FilteredDays,
		HealthChecks: by[ReasonHealthCheck],
		Bots:         by[ReasonBot],
		Localhost:    by[ReasonLocalhost],
		Paths:        by[ReasonPath],
		IPs:          by[ReasonIP],
	}
}

// values is f as audit changes record it.
func values(f Filters) map[string]any {
	return map[string]any{
		"health_checks": f.HealthChecks, "bots": f.Bots, "localhost": f.Localhost,
		"paths": orEmpty(f.Paths), "ips": orEmpty(f.IPs),
	}
}
