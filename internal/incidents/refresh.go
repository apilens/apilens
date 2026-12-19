package incidents

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/alerts/detect"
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
	// OnSeverityRaised announces a Severity rise, in the transaction that
	// made it; at most one is called per Incident every SeverityNotifyEvery.
	// Nil announces nothing.
	OnSeverityRaised func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error
	// OnResolved announces an Incident that resolved on a deploy, in the
	// transaction that resolved it. Nil announces nothing.
	OnResolved func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error
}

// Refresher keeps the cached Impact summary of every Incident: refreshed every
// ImpactEvery while the Incident is open, and computed one last time, final,
// once it has resolved. It also resolves the Incidents that asked to resolve
// when a deploy lands.
type Refresher struct {
	pool   *pgxpool.Pool
	reader *Reader
	logger *slog.Logger
	now    func() time.Time
	raised func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error
	// resolved announces an Incident resolved on a deploy.
	resolved func(ctx context.Context, tx pgx.Tx, id uuid.UUID, at time.Time) error
}

// NewRefresher returns a Refresher over the Postgres pool and the Impact
// reader.
func NewRefresher(pool *pgxpool.Pool, reader *Reader, logger *slog.Logger, opts RefreshOptions) *Refresher {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Refresher{pool: pool, reader: reader, logger: logger, now: opts.Now, raised: opts.OnSeverityRaised, resolved: opts.OnResolved}
}

// Run resolves the Incidents whose deploy landed, then refreshes the ones
// that are due. One Incident failing does not stop the others; the first
// error is returned after all were tried.
func (r *Refresher) Run(ctx context.Context) error {
	now := r.now().UTC()
	q := db.New(r.pool)
	first := r.resolveOnDeploys(ctx, q, now)
	due, err := q.ListIncidentsDueImpact(ctx, now.Add(-ImpactEvery))
	if err != nil {
		return errors.Join(first, fmt.Errorf("incidents: list due impact: %w", err))
	}
	for _, inc := range due {
		if err := r.refresh(ctx, q, inc, now); err != nil {
			r.logger.Error("incidents: refresh impact", "incident", inc.ID, "error", err)
			if first == nil {
				first = err
			}
		}
	}
	if err := r.refreshCauses(ctx, q, now); err != nil && first == nil {
		first = err
	}
	return first
}

// resolveOnDeploys resolves every unresolved Incident that asked to resolve
// when a deploy lands and has one since, and returns the first error after
// all were tried.
func (r *Refresher) resolveOnDeploys(ctx context.Context, q *db.Queries, now time.Time) error {
	due, err := q.ListIncidentsDueDeployResolve(ctx)
	if err != nil {
		return fmt.Errorf("incidents: list due deploy resolves: %w", err)
	}
	var first error
	for _, inc := range due {
		err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
			if _, err := ResolveOnDeploy(ctx, q.WithTx(tx), inc.ID, Deploy{Release: inc.Release, Commit: inc.Commit}, now); err != nil {
				return err
			}
			if r.resolved == nil {
				return nil
			}
			return r.resolved(ctx, tx, inc.ID, now)
		})
		if errors.Is(err, ErrState) {
			continue
		}
		if err != nil {
			r.logger.Error("incidents: resolve on deploy", "incident", inc.ID, "error", err)
			if first == nil {
				first = err
			}
		}
	}
	return first
}

// refreshCauses looks again for the Cause of every unresolved Incident that
// has none yet or was last looked at CauseEvery ago.
func (r *Refresher) refreshCauses(ctx context.Context, q *db.Queries, now time.Time) error {
	due, err := q.ListIncidentsDueCause(ctx, now.Add(-CauseEvery))
	if err != nil {
		return fmt.Errorf("incidents: list due causes: %w", err)
	}
	var first error
	for _, inc := range due {
		if err := r.refreshCause(ctx, q, inc, now); err != nil {
			r.logger.Error("incidents: refresh cause", "incident", inc.ID, "error", err)
			if first == nil {
				first = err
			}
		}
	}
	return first
}

func (r *Refresher) refreshCause(ctx context.Context, q *db.Queries, inc db.ListIncidentsDueCauseRow, now time.Time) error {
	failure, err := FailureForIncident(ctx, q, inc.ID, inc.ProjectID, inc.AppIds)
	if err != nil {
		return err
	}
	shares, err := r.reader.FingerprintBreakdown(ctx, Scope{
		ProjectID: inc.ProjectID, Environment: inc.Environment, AppIDs: inc.AppIds, From: inc.StartedAt, To: now, Failure: failure,
	})
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		return ApplyCause(ctx, q.WithTx(tx), inc.ID, shares, now)
	})
}

func (r *Refresher) refresh(ctx context.Context, q *db.Queries, inc db.ListIncidentsDueImpactRow, now time.Time) error {
	failure, err := FailureForIncident(ctx, q, inc.ID, inc.ProjectID, inc.AppIds)
	if err != nil {
		return err
	}
	to := now
	if inc.ResolvedAt != nil {
		to = inc.ResolvedAt.UTC()
	}
	scope := Scope{
		ProjectID: inc.ProjectID, Environment: inc.Environment, AppIDs: inc.AppIds,
		From: inc.StartedAt, To: to, Failure: failure,
	}
	impact, err := r.reader.Compute(ctx, scope)
	if err != nil {
		return err
	}
	breakdowns, err := r.reader.Breakdowns(ctx, scope)
	if err != nil {
		return err
	}
	s := impact.Summary()
	consumers, endpoints := int32(s.AffectedConsumers), int32(s.EndpointCount)
	var severity SeverityInput
	if inc.ResolvedAt == nil {
		if severity, err = r.severityInput(ctx, q, inc.ID, s); err != nil {
			return err
		}
	}
	return pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		tq := q.WithTx(tx)
		if inc.ResolvedAt == nil {
			res, err := EvaluateSeverity(ctx, tq, inc.ID, severity, now)
			if err != nil {
				return err
			}
			if res.Notify && r.raised != nil {
				if err := r.raised(ctx, tx, inc.ID, now); err != nil {
					return fmt.Errorf("announce severity: %w", err)
				}
			}
		}
		if err := SaveBreakdowns(ctx, tx, inc.ID, breakdowns); err != nil {
			return err
		}
		return tq.SetIncidentImpact(ctx, db.SetIncidentImpactParams{
			ID: inc.ID, AffectedConsumers: &consumers, AnonymousShare: &s.AnonymousShare, EndpointCount: &endpoints,
			PeakFailingShare: &s.PeakFailingShare, Failures: &s.Failures, FailureTrend: s.Trend, ImpactAt: now, Final: inc.ResolvedAt != nil,
		})
	})
}

// severityInput gathers what the Incident's Severity is computed from: its
// Impact summary, its environment, and what its Alerts are.
func (r *Refresher) severityInput(ctx context.Context, q *db.Queries, id uuid.UUID, s ImpactSummary) (SeverityInput, error) {
	production, err := q.IsIncidentEnvironmentProduction(ctx, id)
	if err != nil {
		return SeverityInput{}, fmt.Errorf("environment: %w", err)
	}
	alerts, err := q.ListIncidentAlerts(ctx, &id)
	if err != nil {
		return SeverityInput{}, fmt.Errorf("alerts: %w", err)
	}
	in := SeverityInput{
		Production: production, FailingShare: s.PeakFailingShare, Consumers: s.AffectedConsumers, AnonymousShare: s.AnonymousShare,
	}
	allLatency, anyRule := len(alerts) > 0, false
	for _, a := range alerts {
		kind, _ := SourceOf(a.Kind, a.RuleID, a.HealthCheckID, a.MonitorAppID)
		anyRule = anyRule || kind == SourceRule
		latencyDetector := kind == SourceDetector && a.Detector != nil && *a.Detector == string(detect.LatencyRegression)
		allLatency = allLatency && (kind == SourceRule || latencyDetector)
		in.AppDown = in.AppDown || (kind == SourceUptime && a.State == "triggered")
	}
	if allLatency && anyRule {
		criteria, err := q.ListIncidentRuleCriteria(ctx, &id)
		if err != nil {
			return SeverityInput{}, fmt.Errorf("rule criteria: %w", err)
		}
		rules := make([]RuleCriteria, len(criteria))
		for i, c := range criteria {
			rules[i] = RuleCriteria{Metric: c.Metric, Threshold: c.Threshold}
		}
		f := FailureOf(rules)
		allLatency = f.StatusFrom == 0 && f.SlowerThanMs > 0
	}
	in.LatencyOnly = allLatency
	return in, nil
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
