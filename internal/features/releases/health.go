package releases

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/analytics/endpointdiff"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// The release check (ADR 0026) runs every minute (HealthArgs). A release
// environment is due once it has served MinRequests or was first seen
// MinAge ago, was not checked in the last CheckEvery and was seen in the
// last CandidateWindow; it settles (is no longer re-checked) SettleAfter
// after adoption once its verdict has held that long, unless it is faulty.
//
// The release is compared with the previous release of the app in the
// environment in the project's ordering, preferring the latest adopted one
// before it: the release's traffic since it was first seen (at most
// HealthWindow, the minute still being written left out) against the
// previous release's latest traffic of the same number of requests (whole
// minutes, so about the same). The verdict (verdict.go) is written to
// release_health_checks and release_environments; a release environment
// that turns faulty raises an Alert of the release check, which opens or
// joins an Incident blamed on the release, and one that is no longer faulty
// clears it (IncidentRaiser).

// The release check's thresholds and windows.
const (
	// MinRequests is the traffic after which a release is checked even
	// before MinAge (ADR 0026 min_requests).
	MinRequests = 200
	// MinAge is how long after it was first seen a release is checked
	// whatever its traffic.
	MinAge = 15 * time.Minute
	// CheckEvery is the least time between two checks of a release
	// environment.
	CheckEvery = 5 * time.Minute
	// SettleAfter is how long after adoption an unchanged verdict stops being
	// re-checked.
	SettleAfter = 6 * time.Hour
	// HealthWindow is the most traffic of a release a check reads.
	HealthWindow = time.Hour
	// PreviousLookback bounds how far back the previous release's traffic is
	// read.
	PreviousLookback = 7 * 24 * time.Hour
	// HealthInterval is how often the job runs.
	HealthInterval = time.Minute
	// HealthRetention is how long checks are kept, as incident evidence.
	HealthRetention = 400 * 24 * time.Hour
	// HealthRetentionInterval is how often old checks are deleted.
	HealthRetentionInterval = 24 * time.Hour

	maxEvidenceEndpoints  = 20
	maxEvidenceExceptions = 20
	maxExceptions         = 200
	maxCheckEndpoints     = 500
)

// FaultyRelease is a release environment that just turned faulty.
type FaultyRelease struct {
	ProjectID, AppID         uuid.UUID
	AppName, Environment     string
	ReleaseID                uuid.UUID
	Version, PreviousVersion string
	// Requests is the traffic each side was compared over.
	Requests uint64
	// Value and Baseline are the 5xx rate of the release and of the previous
	// one.
	Value, Baseline float64
	Reasons         []Reason
	At              time.Time
}

// RecoveredRelease is a faulty release environment that no longer is.
type RecoveredRelease struct {
	AlertID    uuid.UUID
	IncidentID *uuid.UUID
	ReleaseID  uuid.UUID
	Version    string
	Verdict    string
	At         time.Time
}

// IncidentRaiser raises and clears the release check's Alerts inside the
// check's transaction (alerts.ReleaseIncidents). Raise returns nil ids when
// the check is turned off for the app.
type IncidentRaiser interface {
	Raise(ctx context.Context, tx pgx.Tx, f FaultyRelease) (alertID, incidentID *uuid.UUID, err error)
	Clear(ctx context.Context, tx pgx.Tx, r RecoveredRelease) error
}

// Window is one release's traffic compared.
type Window struct {
	From    time.Time   `json:"from"`
	To      time.Time   `json:"to"`
	Metrics SideMetrics `json:"metrics"`
}

// PreviousWindow is the previous release's traffic compared.
type PreviousWindow struct {
	ID      string `json:"id" format:"uuid"`
	Version string `json:"version"`
	Window
}

// EndpointStats is one endpoint on one side of the evidence.
type EndpointStats struct {
	Requests        uint64  `json:"requests"`
	ClientErrors    uint64  `json:"client_errors"`
	ServerErrors    uint64  `json:"server_errors"`
	ErrorRate       float64 `json:"error_rate"`
	ServerErrorRate float64 `json:"server_error_rate"`
	P95Ms           float64 `json:"p95_ms"`
}

// EvidenceEndpoint is an endpoint that got worse.
type EvidenceEndpoint struct {
	Method string        `json:"method"`
	Path   string        `json:"path"`
	Before EndpointStats `json:"before"`
	After  EndpointStats `json:"after"`
}

// Evidence is the comparison a check judged (release_health_checks.evidence).
type Evidence struct {
	Current       Window             `json:"current"`
	Previous      *PreviousWindow    `json:"previous"`
	NewExceptions []ExceptionCount   `json:"new_exceptions"`
	Endpoints     []EvidenceEndpoint `json:"endpoints"`
}

// HealthOptions configure the check.
type HealthOptions struct {
	// Now is the clock; time.Now when nil.
	Now func() time.Time
	// MinRequests is MinRequests when zero.
	MinRequests uint64
}

// Health is the release check.
type Health struct {
	pool      *pgxpool.Pool
	ch        driver.Conn
	incidents IncidentRaiser
	logger    *slog.Logger
	opts      HealthOptions
}

// NewHealth returns the release check. incidents may be nil: verdicts are
// recorded and nothing is raised.
func NewHealth(pool *pgxpool.Pool, ch driver.Conn, incidents IncidentRaiser, logger *slog.Logger, opts HealthOptions) *Health {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.MinRequests == 0 {
		opts.MinRequests = MinRequests
	}
	return &Health{pool: pool, ch: ch, incidents: incidents, logger: logger, opts: opts}
}

// Run checks every release environment that is due. One that fails is
// logged and retried on a later run; the first error is returned.
func (h *Health) Run(ctx context.Context) error {
	now := h.opts.Now().UTC()
	checkedBefore, settleBefore := now.Add(-CheckEvery), now.Add(-SettleAfter)
	cands, err := db.New(h.pool).ListHealthCandidates(ctx, db.ListHealthCandidatesParams{
		Since: now.Add(-CandidateWindow), CheckedBefore: &checkedBefore, SettleBefore: &settleBefore,
	})
	if err != nil {
		return fmt.Errorf("releases: health candidates: %w", err)
	}
	young, err := h.youngTraffic(ctx, cands, now)
	if err != nil {
		return err
	}
	var firstErr error
	for _, c := range cands {
		if c.FirstSeen.After(now.Add(-MinAge)) && young[appEnvRelease{appEnv{c.AppID, c.Environment}, c.Version}] < h.opts.MinRequests {
			continue
		}
		if err := h.check(ctx, c, now); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			h.logger.ErrorContext(ctx, "releases: health check failed", "release_id", c.ReleaseID, "environment", c.Environment, "error", err)
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

// youngTraffic reads the requests served by the candidates first seen less
// than MinAge ago, which are due only once they served MinRequests.
func (h *Health) youngTraffic(ctx context.Context, cands []db.ListHealthCandidatesRow, now time.Time) (map[appEnvRelease]uint64, error) {
	projects := map[uuid.UUID]bool{}
	for _, c := range cands {
		if c.FirstSeen.After(now.Add(-MinAge)) {
			projects[c.ProjectID] = true
		}
	}
	out := map[appEnvRelease]uint64{}
	if len(projects) == 0 {
		return out, nil
	}
	rows, err := h.ch.Query(ctx, `
		SELECT app_id, environment, release, sum(requests)
		FROM api_releases_1m
		WHERE project_id IN ? AND bucket >= ?
		GROUP BY app_id, environment, release`, keys(projects), now.Truncate(time.Minute).Add(-MinAge-time.Minute))
	if err != nil {
		return nil, fmt.Errorf("releases: young release traffic: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			k appEnvRelease
			n uint64
		)
		if err := rows.Scan(&k.app, &k.env, &k.release, &n); err != nil {
			return nil, fmt.Errorf("releases: young release traffic: %w", err)
		}
		out[k] += n
	}
	return out, rows.Err()
}

// check judges one release environment and records the verdict.
func (h *Health) check(ctx context.Context, c db.ListHealthCandidatesRow, now time.Time) error {
	cmp, ev, prev, err := h.compare(ctx, c, now)
	if err != nil {
		return err
	}
	verdict, reasons := Judge(cmp)
	reasonsJSON, err := json.Marshal(reasons)
	if err != nil {
		return err
	}
	evJSON, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	var prevID *uuid.UUID
	if prev != nil {
		prevID = &prev.ID
	}
	return pgx.BeginFunc(ctx, h.pool, func(tx pgx.Tx) error {
		q := db.New(tx)
		latest, err := q.GetLatestReleaseHealthCheck(ctx, db.GetLatestReleaseHealthCheckParams{ReleaseID: c.ReleaseID, Environment: c.Environment})
		switch {
		case err == nil && latest.Verdict == verdict && sameID(latest.PreviousReleaseID, prevID):
			err = q.UpdateReleaseHealthCheck(ctx, db.UpdateReleaseHealthCheckParams{ID: latest.ID, CheckedAt: now, Reasons: reasonsJSON, Evidence: evJSON})
		case err == nil || errors.Is(err, pgx.ErrNoRows):
			err = q.InsertReleaseHealthCheck(ctx, db.InsertReleaseHealthCheckParams{
				ID: uuid.New(), ProjectID: c.ProjectID, ReleaseID: c.ReleaseID, Environment: c.Environment,
				PreviousReleaseID: prevID, CheckedAt: now, Verdict: verdict, Reasons: reasonsJSON, Evidence: evJSON,
			})
		}
		if err != nil {
			return fmt.Errorf("releases: record health check: %w", err)
		}

		since := c.HealthSince
		if since == nil || c.Health != verdict {
			since = &now
		}
		alertID, incidentID := c.AlertID, c.IncidentID
		switch {
		case verdict == HealthFaulty && c.Health != HealthFaulty && h.incidents != nil:
			f := FaultyRelease{
				ProjectID: c.ProjectID, AppID: c.AppID, AppName: c.AppName, Environment: c.Environment,
				ReleaseID: c.ReleaseID, Version: c.Version, Requests: ev.Current.Metrics.Requests,
				Value: ev.Current.Metrics.ServerErrorRate, Reasons: reasons, At: now,
			}
			if prev != nil {
				f.PreviousVersion, f.Baseline = prev.Version, ev.Previous.Metrics.ServerErrorRate
			}
			a, i, err := h.incidents.Raise(ctx, tx, f)
			if err != nil {
				return err
			}
			if a != nil {
				alertID, incidentID = a, i
				h.logger.InfoContext(ctx, "release faulty", "project_id", c.ProjectID, "app_id", c.AppID,
					"environment", c.Environment, "release", c.Version, "incident_id", i)
			}
		case verdict != HealthFaulty && c.AlertID != nil && h.incidents != nil:
			if err := h.incidents.Clear(ctx, tx, RecoveredRelease{
				AlertID: *c.AlertID, IncidentID: c.IncidentID, ReleaseID: c.ReleaseID, Version: c.Version, Verdict: verdict, At: now,
			}); err != nil {
				return err
			}
			alertID = nil
		}
		if err := q.SetReleaseHealth(ctx, db.SetReleaseHealthParams{
			ReleaseID: c.ReleaseID, Environment: c.Environment, Health: verdict, CheckedAt: &now, HealthSince: since,
			AlertID: alertID, IncidentID: incidentID,
		}); err != nil {
			return fmt.Errorf("releases: set health: %w", err)
		}
		return nil
	})
}

// MinutesAfter is the whole minutes from a release's first deploy in an
// environment (else its first seen there) to start; 0 when start came first.
func MinutesAfter(firstSeen time.Time, firstDeployAt *time.Time, start time.Time) int {
	from := firstSeen
	if firstDeployAt != nil {
		from = *firstDeployAt
	}
	if d := start.Sub(from); d > 0 {
		return int(d / time.Minute)
	}
	return 0
}

func sameID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// previousRow is the release a check compares against.
type previousRow = db.ListReleasesForHealthRow

// PreviousForHealth picks the release compared against: the latest release
// before id in the ordering that was adopted in the environment, else the
// one right before it. ok is false when id is the first.
func PreviousForHealth(rows []db.ListReleasesForHealthRow, id uuid.UUID, ordering string) (db.ListReleasesForHealthRow, bool) {
	es := make([]Entry, len(rows))
	byID := make(map[uuid.UUID]int, len(rows))
	for i, r := range rows {
		es[i] = Entry{ID: r.ID, Version: r.Version, FirstSeen: r.FirstSeen}
		es[i].Semver, es[i].Parsed = FromColumns(r.SemverMajor, r.SemverMinor, r.SemverPatch, r.SemverPrerelease, r.SemverBuild)
		byID[r.ID] = i
	}
	Sort(es, ordering)
	at := slices.IndexFunc(es, func(e Entry) bool { return e.ID == id })
	if at <= 0 {
		return db.ListReleasesForHealthRow{}, false
	}
	for i := at - 1; i >= 0; i-- {
		if r := rows[byID[es[i].ID]]; r.AdoptedAt != nil {
			return r, true
		}
	}
	return rows[byID[es[at-1].ID]], true
}

// compare reads both sides of a check. Without a previous release, or before
// the release has a whole minute of traffic, only the current side is read.
func (h *Health) compare(ctx context.Context, c db.ListHealthCandidatesRow, now time.Time) (Comparison, Evidence, *previousRow, error) {
	ev := Evidence{NewExceptions: []ExceptionCount{}, Endpoints: []EvidenceEndpoint{}}
	curTo := now.Truncate(time.Minute)
	curFrom := c.FirstSeen.UTC().Truncate(time.Minute)
	if w := curTo.Add(-HealthWindow); curFrom.Before(w) {
		curFrom = w
	}
	ev.Current = Window{From: curFrom, To: curTo}
	if !curFrom.Before(curTo) {
		return Comparison{}, ev, nil, nil
	}
	cur, err := h.metrics(ctx, c, c.Version, curFrom, curTo)
	if err != nil {
		return Comparison{}, ev, nil, err
	}
	ev.Current.Metrics = cur
	rows, err := db.New(h.pool).ListReleasesForHealth(ctx, db.ListReleasesForHealthParams{Environment: c.Environment, ProjectID: c.ProjectID, AppID: &c.AppID})
	if err != nil {
		return Comparison{}, ev, nil, fmt.Errorf("releases: list releases: %w", err)
	}
	prev, ok := PreviousForHealth(rows, c.ReleaseID, c.ReleaseOrdering)
	if !ok {
		return Comparison{Current: cur}, ev, nil, nil
	}
	prevTo := prev.LastSeen.UTC().Truncate(time.Minute).Add(time.Minute)
	if prevTo.After(curTo) {
		prevTo = curTo
	}
	prevFrom, err := h.sameTraffic(ctx, c, prev.Version, prevTo, cur.Requests)
	if err != nil {
		return Comparison{}, ev, nil, err
	}
	pm, err := h.metrics(ctx, c, prev.Version, prevFrom, prevTo)
	if err != nil {
		return Comparison{}, ev, nil, err
	}
	ev.Previous = &PreviousWindow{ID: prev.ID.String(), Version: prev.Version, Window: Window{From: prevFrom, To: prevTo, Metrics: pm}}
	cmp := Comparison{HasPrevious: true, Current: cur, Previous: pm}
	if cmp.Exceptions, err = h.exceptions(ctx, c, prev.Version, curFrom, curTo, prevFrom, prevTo); err != nil {
		return Comparison{}, ev, nil, err
	}
	for _, e := range cmp.Exceptions {
		if e.Before == 0 && e.After > 0 && len(ev.NewExceptions) < maxEvidenceExceptions {
			ev.NewExceptions = append(ev.NewExceptions, e)
		}
	}
	const side = "release = ? AND timestamp >= ? AND timestamp < ?"
	cmp.Endpoints, err = endpointdiff.Compare(ctx, h.ch, endpointdiff.Raw,
		"project_id = ? AND environment = ? AND app_id = ? AND (("+side+") OR ("+side+"))",
		[]any{c.ProjectID, c.Environment, c.AppID, c.Version, curFrom, curTo, prev.Version, prevFrom, prevTo},
		endpointdiff.Side{Cond: side, Args: []any{prev.Version, prevFrom, prevTo}},
		endpointdiff.Side{Cond: side, Args: []any{c.Version, curFrom, curTo}}, maxCheckEndpoints)
	if err != nil {
		return Comparison{}, ev, nil, fmt.Errorf("releases: compare endpoints: %w", err)
	}
	for _, e := range cmp.Endpoints {
		if len(ev.Endpoints) == maxEvidenceEndpoints || e.Change != endpointdiff.Compared || endpointdiff.Regression(e.Before, e.After) <= 0 {
			continue
		}
		ev.Endpoints = append(ev.Endpoints, EvidenceEndpoint{Method: e.Method, Path: e.Path, Before: endpointStats(e.Before), After: endpointStats(e.After)})
	}
	return cmp, ev, &prev, nil
}

func endpointStats(s endpointdiff.Stats) EndpointStats {
	return EndpointStats{Requests: s.Requests, ClientErrors: s.ClientErrors, ServerErrors: s.ServerErrors,
		ErrorRate: s.ErrorRate, ServerErrorRate: s.ServerErrorRate(), P95Ms: s.P95Ms}
}

// metrics reads a release of c's app and environment over [from, to) from
// the release rollup.
func (h *Health) metrics(ctx context.Context, c db.ListHealthCandidatesRow, version string, from, to time.Time) (SideMetrics, error) {
	var (
		m SideMetrics
		q []float32
	)
	if err := h.ch.QueryRow(ctx, `
		SELECT sum(requests), sum(client_errors), sum(server_errors), sum(exceptions),
		       quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95, 0.99)(latency)
		FROM api_releases_1m
		WHERE project_id = ? AND app_id = ? AND environment = ? AND release = ? AND bucket >= ? AND bucket < ?`,
		c.ProjectID, c.AppID, c.Environment, version, from, to,
	).Scan(&m.Requests, &m.ClientErrors, &m.ServerErrors, &m.Exceptions, &q); err != nil {
		return m, fmt.Errorf("releases: release metrics: %w", err)
	}
	if m.Requests > 0 && len(q) > 3 {
		m.P95Ms = finiteMs(q[3])
	}
	return m.withRates(), nil
}

// sameTraffic is the start of the previous release's latest traffic, ending
// at to, that adds up to at least n requests (whole minutes, at most
// PreviousLookback back); its earliest minute when it served fewer.
func (h *Health) sameTraffic(ctx context.Context, c db.ListHealthCandidatesRow, version string, to time.Time, n uint64) (time.Time, error) {
	rows, err := h.ch.Query(ctx, `
		SELECT bucket, sum(requests) AS r
		FROM api_releases_1m
		WHERE project_id = ? AND app_id = ? AND environment = ? AND release = ? AND bucket >= ? AND bucket < ?
		GROUP BY bucket ORDER BY bucket DESC`, c.ProjectID, c.AppID, c.Environment, version, to.Add(-PreviousLookback), to)
	if err != nil {
		return to, fmt.Errorf("releases: previous release traffic: %w", err)
	}
	defer func() { _ = rows.Close() }()
	from, sum := to, uint64(0)
	for rows.Next() && sum < n {
		var (
			b time.Time
			r uint64
		)
		if err := rows.Scan(&b, &r); err != nil {
			return to, fmt.Errorf("releases: previous release traffic: %w", err)
		}
		from, sum = b.UTC(), sum+r
	}
	return from, rows.Err()
}

// exceptions reads the exception types of both releases in their windows,
// with the Issue title of each.
func (h *Health) exceptions(ctx context.Context, c db.ListHealthCandidatesRow, prevVersion string, curFrom, curTo, prevFrom, prevTo time.Time) ([]ExceptionCount, error) {
	const side = "release = ? AND bucket >= ? AND bucket < ?"
	rows, err := h.ch.Query(ctx, `
		SELECT fingerprint_version, fingerprint, sumIf(occurrences, `+side+`) AS a, sumIf(occurrences, `+side+`) AS b
		FROM api_release_errors_1m
		WHERE project_id = ? AND app_id = ? AND environment = ? AND source = 'exception' AND ((`+side+`) OR (`+side+`))
		GROUP BY fingerprint_version, fingerprint
		ORDER BY a DESC, fingerprint LIMIT ?`,
		c.Version, curFrom, curTo, prevVersion, prevFrom, prevTo, c.ProjectID, c.AppID, c.Environment,
		c.Version, curFrom, curTo, prevVersion, prevFrom, prevTo, maxExceptions)
	if err != nil {
		return nil, fmt.Errorf("releases: release exceptions: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []ExceptionCount{}
	var fps []string
	for rows.Next() {
		var e ExceptionCount
		if err := rows.Scan(&e.FingerprintVersion, &e.Fingerprint, &e.After, &e.Before); err != nil {
			return nil, fmt.Errorf("releases: release exceptions: %w", err)
		}
		e.Title = e.Fingerprint
		out = append(out, e)
		fps = append(fps, e.Fingerprint)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("releases: release exceptions: %w", err)
	}
	if len(fps) == 0 {
		return out, nil
	}
	titles := map[string]string{}
	trows, err := h.pool.Query(ctx, `SELECT fingerprint, title FROM issues WHERE app_id = $1 AND fingerprint = ANY($2)`, c.AppID, fps)
	if err != nil {
		return nil, fmt.Errorf("releases: issue titles: %w", err)
	}
	defer trows.Close()
	for trows.Next() {
		var fp, t string
		if err := trows.Scan(&fp, &t); err != nil {
			return nil, fmt.Errorf("releases: issue titles: %w", err)
		}
		titles[fp] = t
	}
	if err := trows.Err(); err != nil {
		return nil, fmt.Errorf("releases: issue titles: %w", err)
	}
	for i := range out {
		if t := titles[out[i].Fingerprint]; t != "" {
			out[i].Title = t
		}
	}
	return out, nil
}

// HealthArgs is the periodic job that checks release environments.
type HealthArgs struct{}

// Kind is the job kind.
func (HealthArgs) Kind() string { return "releases.health" }

// HealthWorker works HealthArgs.
type HealthWorker struct {
	river.WorkerDefaults[HealthArgs]
	health *Health
}

// NewHealthWorker returns the release check worker.
func NewHealthWorker(h *Health) *HealthWorker { return &HealthWorker{health: h} }

// Work runs one check pass.
func (w *HealthWorker) Work(ctx context.Context, _ *river.Job[HealthArgs]) error {
	return w.health.Run(ctx)
}

// PurgeHealthChecks deletes the checks older than HealthRetention at now.
func PurgeHealthChecks(ctx context.Context, pool db.DBTX, now time.Time) (int64, error) {
	n, err := db.New(pool).PurgeReleaseHealthChecks(ctx, now.Add(-HealthRetention))
	if err != nil {
		return 0, fmt.Errorf("releases: purge health checks: %w", err)
	}
	return n, nil
}

// HealthRetentionArgs is the daily job that deletes expired checks.
type HealthRetentionArgs struct{}

// Kind is the job kind.
func (HealthRetentionArgs) Kind() string { return "releases.health_retention" }

// HealthRetentionWorker works HealthRetentionArgs.
type HealthRetentionWorker struct {
	river.WorkerDefaults[HealthRetentionArgs]
	pool   *pgxpool.Pool
	logger *slog.Logger
}

// NewHealthRetentionWorker returns the worker of the retention job.
func NewHealthRetentionWorker(pool *pgxpool.Pool, logger *slog.Logger) *HealthRetentionWorker {
	return &HealthRetentionWorker{pool: pool, logger: logger}
}

// Work deletes the expired checks.
func (w *HealthRetentionWorker) Work(ctx context.Context, _ *river.Job[HealthRetentionArgs]) error {
	n, err := PurgeHealthChecks(ctx, w.pool, time.Now().UTC())
	if err != nil {
		return err
	}
	if n > 0 {
		w.logger.InfoContext(ctx, "release health checks purged", "rows", n)
	}
	return nil
}
