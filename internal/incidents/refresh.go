package incidents

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// RefreshInterval is how often the Impact job looks for Incidents to refresh.
const RefreshInterval = time.Minute

// ImpactEvery is how old an open Incident's Impact summary may get before it
// is computed again.
const ImpactEvery = 5 * time.Minute

// RefreshOptions configure a Refresher.
type RefreshOptions struct {
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

// Refresher keeps the cached Impact summary of every Incident: refreshed every
// ImpactEvery while the Incident is open, and computed one last time, final,
// once it has resolved.
type Refresher struct {
	pool   *pgxpool.Pool
	reader *Reader
	logger *slog.Logger
	now    func() time.Time
}

// NewRefresher returns a Refresher over the Postgres pool and the Impact
// reader.
func NewRefresher(pool *pgxpool.Pool, reader *Reader, logger *slog.Logger, opts RefreshOptions) *Refresher {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Refresher{pool: pool, reader: reader, logger: logger, now: opts.Now}
}

// Run refreshes the Incidents that are due. One Incident failing does not
// stop the others; the first error is returned after all were tried.
func (r *Refresher) Run(ctx context.Context) error {
	now := r.now().UTC()
	q := db.New(r.pool)
	due, err := q.ListIncidentsDueImpact(ctx, now.Add(-ImpactEvery))
	if err != nil {
		return fmt.Errorf("incidents: list due impact: %w", err)
	}
	var first error
	for _, inc := range due {
		if err := r.refresh(ctx, q, inc, now); err != nil {
			r.logger.Error("incidents: refresh impact", "incident", inc.ID, "error", err)
			if first == nil {
				first = err
			}
		}
	}
	return first
}

func (r *Refresher) refresh(ctx context.Context, q *db.Queries, inc db.ListIncidentsDueImpactRow, now time.Time) error {
	criteria, err := q.ListIncidentRuleCriteria(ctx, &inc.ID)
	if err != nil {
		return fmt.Errorf("rule criteria: %w", err)
	}
	rules := make([]RuleCriteria, len(criteria))
	for i, c := range criteria {
		rules[i] = RuleCriteria{Metric: c.Metric, Threshold: c.Threshold}
	}
	to := now
	if inc.ResolvedAt != nil {
		to = inc.ResolvedAt.UTC()
	}
	impact, err := r.reader.Compute(ctx, Scope{
		ProjectID: inc.ProjectID, Environment: inc.Environment, AppIDs: inc.AppIds,
		From: inc.StartedAt, To: to, Failure: FailureOf(rules),
	})
	if err != nil {
		return err
	}
	s := impact.Summary()
	consumers, endpoints := int32(s.AffectedConsumers), int32(s.EndpointCount)
	return q.SetIncidentImpact(ctx, db.SetIncidentImpactParams{
		ID: inc.ID, AffectedConsumers: &consumers, AnonymousShare: &s.AnonymousShare, EndpointCount: &endpoints,
		PeakFailingShare: &s.PeakFailingShare, ImpactAt: now, Final: inc.ResolvedAt != nil,
	})
}

// ImpactArgs is the periodic Impact refresh job.
type ImpactArgs struct{}

// Kind is the job kind.
func (ImpactArgs) Kind() string { return "incidents.impact" }

// ImpactWorker works ImpactArgs.
type ImpactWorker struct {
	river.WorkerDefaults[ImpactArgs]
	refresher *Refresher
}

// NewImpactWorker returns the worker of the Impact refresh job.
func NewImpactWorker(r *Refresher) *ImpactWorker { return &ImpactWorker{refresher: r} }

// Work runs one refresh.
func (w *ImpactWorker) Work(ctx context.Context, _ *river.Job[ImpactArgs]) error {
	return w.refresher.Run(ctx)
}
