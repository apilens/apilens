package perfissues

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

// The scan job.
//
// Every minute, per project, it reads the traces whose first stored span
// started after the project's watermark and before now minus Settle, oldest
// first, a page at a time: the trace index (api_traces) names them, api_spans
// holds their spans. The detectors run over each trace and the findings go to
// api_perf_issue_events, whose materialized views count them in the error
// rollups. The watermark (perf_issue_state) then moves to the page's last
// trace.
//
// A finding is stored once:
//   - one runner per project: a transaction-scoped Postgres advisory lock is
//     held while a project is scanned (pg_try_advisory_xact_lock).
//   - before a page's findings are inserted, the findings already stored for
//     the page's traces are read, and those are left out. A page that is
//     scanned again (a crash or a failed watermark write after the insert, or
//     a trace that crosses an hour of the index and so shows up later) inserts
//     nothing new, so the rollups, which count every inserted row, do not
//     double count.
//
// What is left: ClickHouse writes the event rows and pushes them to the two
// rollup views in one INSERT, but not atomically. An INSERT that fails after
// the event part was written and before both views were leaves those findings
// out of a rollup for good, because the replay sees the events and skips
// them. The error is an undercount, never a double count. insert
// deduplication tokens were tried and not used: on ClickHouse 26.8 a replayed
// token is deduplicated in the event table but still pushed to the views
// unless the rollup tables themselves keep a deduplication window, and a
// window there would drop identical blocks of the exception and response
// views, which are legitimate.
//
// Bounds: PageTraces traces per page, MaxPages pages per project and run,
// SpansPerTrace spans per trace (a larger trace is skipped and counted),
// Budget for the whole run. A project that is behind catches up over the
// following runs; one that is more than MaxLag behind skips ahead.

// Interval is how often the scan job runs.
const Interval = time.Minute

// Options bound one run.
type Options struct {
	// Settle is how long after a trace started the job waits before scanning
	// it, so the spans still in the SDK's and the sink's batches are stored.
	Settle time.Duration
	// InitialLookback is how far back the first scan of a project starts.
	InitialLookback time.Duration
	// MaxLag is the furthest a watermark may fall behind; an older one skips
	// ahead to now minus MaxLag.
	MaxLag time.Duration
	// PageTraces is the number of traces read per page.
	PageTraces int
	// MaxPages is the number of pages scanned per project and run.
	MaxPages int
	// SpansPerTrace is the most spans a trace may have to be scanned.
	SpansPerTrace int
	// Budget is how long a run may start new pages for.
	Budget time.Duration
	// QueryTimeout bounds each ClickHouse statement.
	QueryTimeout time.Duration
	// Projects, when set, limits the job to these projects (tests).
	Projects []uuid.UUID
}

// DefaultOptions are the production bounds.
func DefaultOptions() Options {
	return Options{
		Settle: 2 * time.Minute, InitialLookback: time.Hour, MaxLag: 24 * time.Hour,
		PageTraces: 200, MaxPages: 10, SpansPerTrace: 2000,
		Budget: 40 * time.Second, QueryTimeout: 20 * time.Second,
	}
}

// Metrics are the job's Prometheus series.
type Metrics struct {
	traces   *prometheus.CounterVec
	findings *prometheus.CounterVec
	failures prometheus.Counter
	behind   prometheus.Counter
	lag      prometheus.Gauge
}

// NewMetrics registers the job's series on reg (nil: unregistered).
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		traces: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "apilens_perf_issues_traces_total",
			Help: "Traces the performance scan handled, by outcome (scanned, too_many_spans)."}, []string{"outcome"}),
		findings: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "apilens_perf_issues_findings_total",
			Help: "Performance findings stored, by detector."}, []string{"detector"}),
		failures: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_perf_issues_failures_total",
			Help: "Projects whose performance scan ended early with an error; the scan resumes from the watermark."}),
		behind: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_perf_issues_budget_exhausted_total",
			Help: "Projects a run left with traces still to scan because a page or time budget ran out."}),
		lag: prometheus.NewGauge(prometheus.GaugeOpts{Name: "apilens_perf_issues_lag_seconds",
			Help: "How far the oldest project watermark was behind the settle point at the end of the last run."}),
	}
	if reg != nil {
		reg.MustRegister(m.traces, m.findings, m.failures, m.behind, m.lag)
	}
	return m
}

// Result counts what one run did.
type Result struct {
	Projects int // projects scanned
	Traces   int // traces the detectors ran over
	Skipped  int // traces with more than SpansPerTrace spans
	Findings int // findings stored
	Known    int // findings that were already stored
	Behind   int // projects left with traces still to scan
}

// Scanner runs the detectors over stored traces.
type Scanner struct {
	pool    *pgxpool.Pool
	ch      driver.Conn
	logger  *slog.Logger
	metrics *Metrics
	opts    Options
	now     func() time.Time

	mu sync.Mutex
	rr int // the project the next run starts with
}

// New returns a Scanner with the production bounds.
func New(pool *pgxpool.Pool, conn driver.Conn, logger *slog.Logger, metrics *Metrics) *Scanner {
	if metrics == nil {
		metrics = NewMetrics(nil)
	}
	return &Scanner{pool: pool, ch: conn, logger: logger, metrics: metrics, opts: DefaultOptions(), now: time.Now}
}

// WithClock sets the clock (tests).
func (s *Scanner) WithClock(now func() time.Time) *Scanner { s.now = now; return s }

// WithOptions replaces the bounds (tests).
func (s *Scanner) WithOptions(o Options) *Scanner { s.opts = o; return s }

// Run scans every project once, within the budget. It returns the first
// error; the other projects are still scanned.
func (s *Scanner) Run(ctx context.Context) (Result, error) {
	var res Result
	projects := s.opts.Projects
	if projects == nil {
		rows, err := s.pool.Query(ctx, `SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY id`)
		if err != nil {
			return res, fmt.Errorf("perfissues: list projects: %w", err)
		}
		if projects, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID]); err != nil {
			return res, fmt.Errorf("perfissues: list projects: %w", err)
		}
	}
	if len(projects) == 0 {
		s.metrics.lag.Set(0)
		return res, nil
	}
	// Each run starts with the next project, so the time budget is shared
	// fairly when it does not cover them all.
	s.mu.Lock()
	start := s.rr % len(projects)
	s.rr = start + 1
	s.mu.Unlock()

	deadline := time.Now().Add(s.opts.Budget)
	upTo := s.now().UTC().Add(-s.opts.Settle).Truncate(time.Microsecond)
	var firstErr error
	var lag time.Duration
	for i := range projects {
		p := projects[(start+i)%len(projects)]
		if ctx.Err() != nil {
			break
		}
		through, done, err := s.scanProject(ctx, p, upTo, deadline, &res)
		if err != nil {
			s.metrics.failures.Inc()
			s.logger.ErrorContext(ctx, "perfissues: scan failed", "project_id", p, "error", err)
			if firstErr == nil {
				firstErr = err
			}
		}
		if !done {
			res.Behind++
			s.metrics.behind.Inc()
		}
		if !through.IsZero() && upTo.Sub(through) > lag {
			lag = upTo.Sub(through)
		}
	}
	s.metrics.lag.Set(lag.Seconds())
	return res, firstErr
}

// cursor is where a project's next page starts: after the trace that started
// at t with id trace.
type cursor struct {
	t     time.Time
	trace string
}

type traceRef struct {
	id    string
	start time.Time
}

// scanProject scans the project's traces from its watermark towards upTo. It
// returns the watermark it reached and whether nothing is left before upTo.
func (s *Scanner) scanProject(ctx context.Context, project uuid.UUID, upTo, deadline time.Time, res *Result) (time.Time, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return time.Time{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// One scan per project at a time. The lock lives as long as tx; the
	// watermark is written outside it so each page's progress is kept.
	var locked bool
	if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended('perfissues.scan:' || $1::text, 0))`, project).Scan(&locked); err != nil {
		return time.Time{}, false, err
	}
	if !locked {
		return time.Time{}, true, nil // another runner has it
	}
	var cur cursor
	err = tx.QueryRow(ctx, `SELECT scanned_through, scanned_trace_id FROM perf_issue_state WHERE project_id = $1`, project).Scan(&cur.t, &cur.trace)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		cur = cursor{t: upTo.Add(s.opts.Settle - s.opts.InitialLookback)}
	case err != nil:
		return time.Time{}, false, err
	}
	cur.t = cur.t.UTC()
	if floor := upTo.Add(s.opts.Settle - s.opts.MaxLag); cur.t.Before(floor) {
		s.logger.WarnContext(ctx, "perfissues: watermark too far behind, skipping ahead", "project_id", project, "from", cur.t, "to", floor)
		cur = cursor{t: floor}
	}
	if !cur.t.Before(upTo) {
		return cur.t, true, nil
	}
	res.Projects++
	for page := 0; ; page++ {
		if page >= s.opts.MaxPages || time.Now().After(deadline) {
			return cur.t, false, nil
		}
		traces, err := s.page(ctx, project, cur, upTo)
		if err != nil {
			return cur.t, false, fmt.Errorf("list traces: %w", err)
		}
		if len(traces) > 0 {
			if err := s.scanTraces(ctx, project, traces, res); err != nil {
				return cur.t, false, err
			}
		}
		done := len(traces) < s.opts.PageTraces
		if done {
			// Nothing is left before upTo: every trace that started before it
			// is scanned, and the next run reads from upTo on.
			cur = cursor{t: upTo}
		} else {
			last := traces[len(traces)-1]
			cur = cursor{t: last.start, trace: last.id}
		}
		if _, err := s.pool.Exec(ctx, `
			INSERT INTO perf_issue_state (project_id, scanned_through, scanned_trace_id) VALUES ($1, $2, $3)
			ON CONFLICT (project_id) DO UPDATE SET scanned_through = EXCLUDED.scanned_through, scanned_trace_id = EXCLUDED.scanned_trace_id`,
			project, cur.t, cur.trace); err != nil {
			return cur.t, false, fmt.Errorf("write watermark: %w", err)
		}
		if done {
			return cur.t, true, nil
		}
	}
}

func (s *Scanner) query(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.opts.QueryTimeout)
}

// page lists the next PageTraces traces after cur that started before upTo,
// oldest first. A trace has one index row per hour it has spans in; the hour
// before the cursor is read too, so a trace that began just before an hour
// boundary keeps its true start.
func (s *Scanner) page(ctx context.Context, project uuid.UUID, cur cursor, upTo time.Time) ([]traceRef, error) {
	qctx, cancel := s.query(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT trace_id, toUnixTimestamp64Micro(min(started_at)) AS s
		FROM api_traces
		WHERE project_id = ?
		  AND bucket >= toStartOfHour(fromUnixTimestamp64Micro(?, 'UTC')) - INTERVAL 1 HOUR
		  AND bucket <= toStartOfHour(fromUnixTimestamp64Micro(?, 'UTC'))
		GROUP BY trace_id
		HAVING (s > ? OR (s = ? AND trace_id > ?)) AND s < ?
		ORDER BY s, trace_id
		LIMIT ?`,
		project, cur.t.UnixMicro(), upTo.UnixMicro(), cur.t.UnixMicro(), cur.t.UnixMicro(), cur.trace, upTo.UnixMicro(), s.opts.PageTraces)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []traceRef
	for rows.Next() {
		var id string
		var micros int64
		if err := rows.Scan(&id, &micros); err != nil {
			return nil, err
		}
		out = append(out, traceRef{id: id, start: time.UnixMicro(micros).UTC()})
	}
	return out, rows.Err()
}

// findingKey is the identity of a finding within a project.
type findingKey struct {
	trace, detector, parent, fingerprint string
}

// scanTraces runs the detectors over one page of traces and stores the
// findings that are not stored yet.
func (s *Scanner) scanTraces(ctx context.Context, project uuid.UUID, traces []traceRef, res *Result) error {
	ids := make([]string, len(traces))
	oldest := traces[0].start
	for i, t := range traces {
		ids[i] = t.id
		if t.start.Before(oldest) {
			oldest = t.start
		}
	}
	// Partition pruning only: a trace's spans are not older than its start.
	since := oldest.Add(-time.Hour).UnixMicro()
	spans, err := s.spans(ctx, project, ids, since)
	if err != nil {
		return fmt.Errorf("read spans: %w", err)
	}
	type found struct {
		trace string
		Finding
	}
	var findings []found
	for _, t := range traces {
		ss := spans[t.id]
		if len(ss) > s.opts.SpansPerTrace {
			res.Skipped++
			s.metrics.traces.WithLabelValues("too_many_spans").Inc()
			continue
		}
		res.Traces++
		s.metrics.traces.WithLabelValues("scanned").Inc()
		for _, f := range Detect(ss) {
			findings = append(findings, found{t.id, f})
		}
	}
	if len(findings) == 0 {
		return nil
	}
	known, err := s.known(ctx, project, ids, since)
	if err != nil {
		return fmt.Errorf("read stored findings: %w", err)
	}
	qctx, cancel := s.query(ctx)
	defer cancel()
	batch, err := s.ch.PrepareBatch(qctx, `INSERT INTO api_perf_issue_events
		(project_id, app_id, environment, timestamp, detected_at, detector, fingerprint_version, fingerprint, trace_id,
		 parent_span_id, span_id, root_method, root_path, consumer_id, calls, total_ms, max_ms, dep_system, dep_target, subject)`)
	if err != nil {
		return fmt.Errorf("store findings: %w", err)
	}
	defer func() { _ = batch.Abort() }()
	detected := s.now().UTC()
	stored := map[string]int{}
	for _, f := range findings {
		k := findingKey{f.trace, f.Detector, f.ParentSpanID, f.Fingerprint}
		if known[k] {
			res.Known++
			continue
		}
		known[k] = true
		if err := batch.Append(project, f.AppID, f.Environment, f.Timestamp.UTC(), detected, f.Detector, uint8(fingerprint.Version), f.Fingerprint, f.trace,
			f.ParentSpanID, f.SpanID, f.RootMethod, f.RootPath, f.ConsumerID, f.Calls, f.TotalMs, f.MaxMs, f.DepSystem, f.DepTarget, f.Subject); err != nil {
			return fmt.Errorf("store findings: %w", err)
		}
		stored[f.Detector]++
	}
	if len(stored) == 0 {
		return nil
	}
	if err := batch.Send(); err != nil {
		return fmt.Errorf("store findings: %w", err)
	}
	for detector, n := range stored {
		res.Findings += n
		s.metrics.findings.WithLabelValues(detector).Add(float64(n))
	}
	return nil
}

// spans reads the spans of the traces, at most SpansPerTrace+1 each (one more
// than the cap tells a trace that is over it). A span stored twice counts
// once.
func (s *Scanner) spans(ctx context.Context, project uuid.UUID, traces []string, sinceMicros int64) (map[string][]Span, error) {
	qctx, cancel := s.query(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT trace_id, span_id, parent_span_id, name, ts, duration_ms, app_id, environment,
			root_method, root_path, consumer_id, dep_kind, dep_system, dep_target, dep_operation, statement, url, method
		FROM (
			SELECT trace_id, span_id, parent_span_id, name, toUnixTimestamp64Micro(timestamp) AS ts, duration_ms, app_id, environment,
				root_method, root_path, consumer_id, dep_kind, dep_system, dep_target, dep_operation,
				if(dep_kind = 'db', if(attributes['db.query.text'] != '', attributes['db.query.text'], attributes['db.statement']), '') AS statement,
				if(dep_kind = 'http', multiIf(attributes['url.full'] != '', attributes['url.full'], attributes['http.url'] != '', attributes['http.url'],
					attributes['url.path'] != '', attributes['url.path'], attributes['http.target']), '') AS url,
				if(dep_kind = 'http', if(attributes['http.request.method'] != '', attributes['http.request.method'], attributes['http.method']), '') AS method
			FROM api_spans
			WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Micro(?, 'UTC')
			ORDER BY trace_id, timestamp, span_id
			LIMIT 1 BY trace_id, span_id
		)
		ORDER BY trace_id, ts, span_id
		LIMIT ? BY trace_id`, project, traces, sinceMicros, s.opts.SpansPerTrace+1)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := make(map[string][]Span, len(traces))
	for rows.Next() {
		var trace string
		var micros int64
		var sp Span
		if err := rows.Scan(&trace, &sp.SpanID, &sp.ParentSpanID, &sp.Name, &micros, &sp.DurationMs, &sp.AppID, &sp.Environment,
			&sp.RootMethod, &sp.RootPath, &sp.ConsumerID, &sp.DepKind, &sp.DepSystem, &sp.DepTarget, &sp.DepOperation,
			&sp.Statement, &sp.URL, &sp.Method); err != nil {
			return nil, err
		}
		sp.Start = time.UnixMicro(micros).UTC()
		out[trace] = append(out[trace], sp)
	}
	return out, rows.Err()
}

// known reads the findings already stored for the traces.
func (s *Scanner) known(ctx context.Context, project uuid.UUID, traces []string, sinceMicros int64) (map[findingKey]bool, error) {
	qctx, cancel := s.query(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT DISTINCT trace_id, detector, parent_span_id, fingerprint
		FROM api_perf_issue_events
		WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Micro(?, 'UTC')`, project, traces, sinceMicros)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := map[findingKey]bool{}
	for rows.Next() {
		var k findingKey
		if err := rows.Scan(&k.trace, &k.detector, &k.parent, &k.fingerprint); err != nil {
			return nil, err
		}
		out[k] = true
	}
	return out, rows.Err()
}

// Args is the periodic scan job.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "perfissues.scan" }

// InsertOpts never retries a run: the next period's run picks up at the
// watermark, and a retry could overlap it.
func (Args) InsertOpts() river.InsertOpts { return river.InsertOpts{MaxAttempts: 1} }

// Worker works Args.
type Worker struct {
	river.WorkerDefaults[Args]
	scanner *Scanner
}

// NewWorker returns the scan worker.
func NewWorker(s *Scanner) *Worker { return &Worker{scanner: s} }

// Work runs one scan.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error {
	_, err := w.scanner.Run(ctx)
	return err
}
