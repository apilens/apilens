// Package llmreconcile links LLM calls that frameworks reported as spans to
// the requests that made them (ADR 0011, plan P7.3, spec D8).
//
// OTLP GenAI spans carry no endpoint or consumer, and a framework's span can
// arrive before the request row of its trace. Ingest therefore holds the
// calls it derives from them in api_llm_calls_pending. Every 60 s this job
// reads the pending calls and links each one to the request it proves it
// belongs to: the nearest request above it in the span tree, or a request
// of the same app in its trace that was running when the call started. A
// call made in another service is linked only through the span tree. The
// call moves to api_llm_calls with that request's method, path and consumer
// once the request has ended plus LinkGrace (so the SDK's own report of the
// same call, flushed with the request, is stored first and the span is
// dropped as its twin). A call with no proven request moves as attribution
// 'none', with no consumer, Timeout after it ended (or after it arrived),
// or up to OpenCap after it started while a span above it is still open.
// root_endpoint (B7) and a missing agent name come from the span tree.
//
// Each call reaches api_llm_calls exactly once:
//   - one runner: a transaction-scoped Postgres advisory lock is held for the
//     run (pg_try_advisory_xact_lock, so it also works behind PgBouncer in
//     transaction mode), and the job kind is never retried;
//   - every move, normal, timed out or aged, first reads the stored calls by
//     the exact keys of the pending ones (trace and span; trace and response
//     id) and, for a call the SDK captured without a shared id, the same
//     model in the same trace within 50 ms, matched one to one (A16). A call
//     stored by a run whose mark write failed is found that way and dropped;
//   - a moved call is marked in pending by a newer row version (the table is
//     a ReplacingMergeTree read with FINAL), never by a mutation.
//
// Transient failures never lose data. An error that is infrastructure (a
// ClickHouse timeout, TOO_MANY_PARTS, a network or context error) ends the
// run and counts nothing against the calls. Any other failure is bisected
// down to single calls; a call that fails on its own, in a run where other
// writes succeeded, counts one attempt. After PoisonAfter attempts it is
// moved unattributed without its trace, or, if even that fails, kept in
// api_llm_calls_dead with the error (logged and metered): the only path that
// takes a call out of api_llm_calls.
//
// Fairness: projects with pending calls are served round-robin, ProjectPages
// pages each per run, each resuming from its own cursor, until RunBudget;
// no page starts with less than PageReserve left. Calls older than AgeOut
// are moved (as 'none' if unlinked) before the pending TTL, and calls still
// pending after a day are metered.
//
// Throughput: a page of PageRows calls costs a few reads per 500 traces;
// at a few hundred ms per page that is roughly 10k calls per second.
//
// The same job is the trace attribution job of ADR 0012 (plan P8): after
// the LLM calls, each run attributes the spans that arrived without a
// request and derives dependency summaries from them (spans.go). That phase
// has its own lock, budget and tables and never touches an LLM call.
package llmreconcile

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"slices"
	"sync"
	"syscall"
	"time"

	sqldriver "database/sql/driver"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/pipeline"
)

const (
	// Interval is how often the job runs.
	Interval = time.Minute
	// Timeout is how long after a call ended (or arrived, if later) it waits
	// for a proven request before it is stored unattributed.
	Timeout = 10 * time.Minute
	// OpenCap is how long after its start a call waits while a span above it
	// has not been exported yet (a long or streaming request still running).
	OpenCap = time.Hour
	// Grace lets a call the SDK also reported land first.
	Grace = 30 * time.Second
	// LinkGrace is how long after its request ended a linked call is held,
	// so the SDK's report of the same call (sent with the request) is stored
	// first and the span is dropped as its twin.
	LinkGrace = time.Minute
	// SameCallWindow is how close the SDK's report and a span of one call
	// without a shared response id start (spec D7's fallback key).
	SameCallWindow = 50 * time.Millisecond
	// PoisonAfter is how many runs a call must fail on its own before it is
	// moved without its trace, or dead-lettered.
	PoisonAfter = 3
	// AgeOut is the call age at which it moves whatever happens; ReadAge the
	// oldest call read (the pending TTL drops a call's day at 9 days).
	AgeOut  = 6 * 24 * time.Hour
	ReadAge = 8 * 24 * time.Hour
	// StaleAfter is how long a call may stay pending before it is metered.
	StaleAfter = 24 * time.Hour

	keyChunk    = 500 // keys or trace ids per IN list
	spanChunk   = 100 // traces per span read
	traceWindow = 6 * time.Hour
	treeDepth   = 256
	// lockKey is the Postgres advisory lock of the job ("llmr").
	lockKey = int64(0x6c6c6d72)
)

// Options tune a Reconciler; tests shrink them.
type Options struct {
	PageRows      int           // pending calls read per page
	ProjectPages  int           // pages per project per run
	MaxPages      int           // pages per run (0: no limit but time)
	RunBudget     time.Duration // a run starts no page after this
	PageReserve   time.Duration // nor with less than this left
	QueryTimeout  time.Duration // per read
	SpansPerTrace int           // spans read per trace
	ReqsPerTrace  int           // requests read per trace
	StoredPerKey  int           // SDK calls read per trace for the time fallback
	SpanBudget    time.Duration // the span phase starts no page after this
	// Projects, when set, limits the job to these projects (tests sharing
	// one ClickHouse).
	Projects []uuid.UUID
}

// DefaultOptions are the production limits.
func DefaultOptions() Options {
	return Options{PageRows: 5000, ProjectPages: 4, RunBudget: 40 * time.Second, PageReserve: 10 * time.Second,
		QueryTimeout: 20 * time.Second, SpansPerTrace: 2000, ReqsPerTrace: 50, StoredPerKey: 2000,
		SpanBudget: 8 * time.Second}
}

// Args is the periodic reconcile job.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "llm.reconcile" }

// InsertOpts never retries a run: the next period's run picks up where it
// left off, and a retry could overlap it.
func (Args) InsertOpts() river.InsertOpts { return river.InsertOpts{MaxAttempts: 1} }

// Result counts what one run did.
type Result struct {
	Linked      int   // moved with a request
	Unlinked    int   // moved as attribution 'none'
	Aged        int   // of those, moved because they reached AgeOut
	Duplicates  int   // dropped: already stored
	Waiting     int   // left for a later run
	Suspects    int   // calls that failed on their own this run
	Attempts    int   // attempts counted against them
	DeadLetters int   // kept in api_llm_calls_dead
	Stale       int   // calls pending longer than StaleAfter
	Skipped     bool  // another run holds the lock
	Infra       error // the infrastructure failure that ended the run, if any
}

// Metrics are the job's Prometheus series.
type Metrics struct {
	moved  *prometheus.CounterVec
	infra  prometheus.Counter
	poison *prometheus.CounterVec
	stale  prometheus.Gauge
	// the span phase (spans.go)
	spans     *prometheus.CounterVec
	summaries prometheus.Counter
	spanInfra prometheus.Counter
}

// NewMetrics registers the job's series on reg (nil: unregistered).
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		moved: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "apilens_llm_reconcile_calls_total",
			Help: "Framework-span LLM calls the reconcile job handled, by outcome (linked, unlinked, aged, duplicate)."}, []string{"outcome"}),
		infra: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_llm_reconcile_infra_failures_total",
			Help: "Reconcile runs ended early by an infrastructure failure; no call is counted against for them."}),
		poison: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "apilens_llm_reconcile_poison_total",
			Help: "Calls that failed on their own: attempt counted, moved without their trace, or dead-lettered."}, []string{"outcome"}),
		stale: prometheus.NewGauge(prometheus.GaugeOpts{Name: "apilens_llm_reconcile_stale_calls",
			Help: "Framework-span LLM calls pending for more than a day at the last run."}),
		spans: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "apilens_trace_attribution_spans_total",
			Help: "Spans that arrived without a request and were settled by the attribution job, by outcome (linked, unlinked)."}, []string{"outcome"}),
		summaries: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_trace_attribution_summaries_total",
			Help: "Estimated dependency summaries written from spans (a request is counted each time its summary is rewritten)."}),
		spanInfra: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_trace_attribution_infra_failures_total",
			Help: "Span attribution phases ended early by an infrastructure failure; the spans stay queued."}),
	}
	if reg != nil {
		reg.MustRegister(m.moved, m.infra, m.poison, m.stale, m.spans, m.summaries, m.spanInfra)
	}
	return m
}

// pendingRow is a pending call with its reconcile state.
type pendingRow struct {
	pipeline.LlmPendingRow
	attempts uint8
	version  uint64
}

func (p pendingRow) key() string { return p.TraceID + "/" + p.SpanID }

// cursor is where a project's next page starts.
type cursor struct{ trace, span string }

// Reconciler moves pending calls.
type Reconciler struct {
	ch      driver.Conn
	pool    *pgxpool.Pool // nil: no lock (tests)
	logger  *slog.Logger
	metrics *Metrics
	opts    Options
	now     func() time.Time

	mu      sync.Mutex
	rr      int                  // next project to serve, round-robin
	cursors map[uuid.UUID]cursor // where each project's next page starts
	// the same two for the span phase (spans.go)
	spanRR      int
	spanCursors map[uuid.UUID]cursor

	// Seams for tests: the trace reads, the stored-call reads and the call
	// writes of a set of calls, and the dead-letter write.
	load   func(ctx context.Context, project uuid.UUID, calls []pendingRow) (map[string]*trace, error)
	stored func(ctx context.Context, project uuid.UUID, calls []pendingRow) (*storedCalls, error)
	insert func(ctx context.Context, project uuid.UUID, rows []pipeline.LlmCallRow) error
	dead   func(ctx context.Context, rows []deadRow) error
}

// New returns a Reconciler over conn, locking through pool.
func New(conn driver.Conn, pool *pgxpool.Pool, logger *slog.Logger, metrics *Metrics) *Reconciler {
	if metrics == nil {
		metrics = NewMetrics(nil)
	}
	r := &Reconciler{ch: conn, pool: pool, logger: logger, metrics: metrics, opts: DefaultOptions(), now: time.Now,
		cursors: map[uuid.UUID]cursor{}, spanCursors: map[uuid.UUID]cursor{}}
	r.load, r.stored, r.dead = r.loadTraces, r.loadStored, r.writeDead
	ins := pipeline.ClickHouseInserters(conn).LlmCalls
	r.insert = func(ctx context.Context, _ uuid.UUID, rows []pipeline.LlmCallRow) error {
		return insertByDay(ctx, ins, rows)
	}
	return r
}

// WithClock sets the clock (tests).
func (r *Reconciler) WithClock(now func() time.Time) *Reconciler {
	r.now = now
	return r
}

// WithOptions sets the limits (tests).
func (r *Reconciler) WithOptions(o Options) *Reconciler {
	r.opts = o
	return r
}

// insertByDay writes rows one day (partition of api_llm_calls) at a time. A
// failure after some days were written leaves them stored; the retry finds
// them by their exact keys and drops them.
func insertByDay(ctx context.Context, ins pipeline.Inserter[pipeline.LlmCallRow], rows []pipeline.LlmCallRow) error {
	byDay := map[string][]pipeline.LlmCallRow{}
	var days []string
	for _, row := range rows {
		d := row.Timestamp.UTC().Format(time.DateOnly)
		if _, ok := byDay[d]; !ok {
			days = append(days, d)
		}
		byDay[d] = append(byDay[d], row)
	}
	for _, d := range days {
		if err := ins(ctx, byDay[d]); err != nil {
			return err
		}
	}
	return nil
}

// infraCodes are ClickHouse error codes of the server or the network, not
// of the data: they say nothing about the calls being written.
var infraCodes = map[int32]bool{
	3: true, 32: true, 159: true, 160: true, 164: true, 202: true, 209: true, 210: true, 236: true, 241: true,
	242: true, 252: true, 319: true, 394: true, 425: true, 439: true, 999: true,
}

// isInfra reports whether err is a failure of the infrastructure rather
// than of the calls.
func isInfra(err error) bool {
	var ex *clickhouse.Exception
	var nerr net.Error
	switch {
	case err == nil:
		return false
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded),
		errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, net.ErrClosed),
		errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE),
		errors.Is(err, clickhouse.ErrAcquireConnTimeout), errors.Is(err, sqldriver.ErrBadConn):
		return true
	case errors.As(err, &ex):
		return infraCodes[ex.Code]
	case errors.As(err, &nerr):
		return true
	}
	return false
}

// run is the state of one Run.
type run struct {
	r        *Reconciler
	ctx      context.Context
	now      time.Time
	deadline time.Time
	res      Result
	marks    []mark
	suspects []suspect
	wrote    bool // some insert succeeded: the store is up
	pages    int
}

type suspect struct {
	row pendingRow
	err error
}

// Run reconciles the calls pending now. It returns Skipped when another
// run holds the lock, and Infra when an infrastructure failure ended it.
func (r *Reconciler) Run(ctx context.Context) (Result, error) {
	if r.pool != nil {
		tx, err := r.pool.Begin(ctx)
		if err != nil {
			return Result{}, fmt.Errorf("llm reconcile lock: %w", err)
		}
		// Ending the transaction releases the lock, whatever happens to ctx.
		defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
		var ok bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock($1)`, lockKey).Scan(&ok); err != nil {
			return Result{}, fmt.Errorf("llm reconcile lock: %w", err)
		}
		if !ok {
			return Result{Skipped: true}, nil
		}
	}
	now := r.now().UTC()
	ru := &run{r: r, now: now, deadline: time.Now().Add(r.opts.RunBudget)}
	var cancel context.CancelFunc
	ru.ctx, cancel = context.WithDeadline(ctx, ru.deadline.Add(r.opts.PageReserve))
	defer cancel()

	projects, err := r.projects(ru)
	if err != nil {
		r.metrics.infra.Inc()
		ru.res.Infra = err
		return ru.res, nil
	}
	r.mu.Lock()
	start := r.rr
	r.mu.Unlock()
	served := 0
	for i := range projects {
		if ru.res.Infra != nil || !ru.pageAllowed() {
			break
		}
		p := projects[(start+i)%len(projects)]
		ru.serveProject(p)
		served++
	}
	r.mu.Lock()
	if len(projects) > 0 {
		r.rr = (start + served) % len(projects)
	}
	r.mu.Unlock()
	ru.settleSuspects()
	ru.writeMarks()
	if ru.res.Infra != nil {
		r.metrics.infra.Inc()
		r.logger.WarnContext(ctx, "llm reconcile: infrastructure failure, run ended; no call counted against", "error", ru.res.Infra)
	}
	return ru.res, nil
}

// pageAllowed reports whether another page may start.
func (ru *run) pageAllowed() bool {
	if ru.r.opts.MaxPages > 0 && ru.pages >= ru.r.opts.MaxPages {
		return false
	}
	return time.Until(ru.deadline) > 0 && ru.ctx.Err() == nil
}

func (ru *run) query() (context.Context, context.CancelFunc) {
	return context.WithTimeout(ru.ctx, ru.r.opts.QueryTimeout)
}

// projects lists the projects with pending calls, in id order, and meters
// the calls pending for more than StaleAfter.
func (r *Reconciler) projects(ru *run) ([]uuid.UUID, error) {
	qctx, cancel := ru.query()
	defer cancel()
	rows, err := r.ch.Query(qctx, `SELECT project_id, countIf(received_at < fromUnixTimestamp64Milli(?, 'UTC'))
		FROM api_llm_calls_pending FINAL WHERE moved = 0 AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
		GROUP BY project_id ORDER BY project_id`, ru.now.Add(-StaleAfter).UnixMilli(), ru.now.Add(-ReadAge).UnixMilli())
	if err != nil {
		return nil, fmt.Errorf("list pending projects: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []uuid.UUID
	stale := uint64(0)
	for rows.Next() {
		var p uuid.UUID
		var n uint64
		if err := rows.Scan(&p, &n); err != nil {
			return nil, err
		}
		if len(r.opts.Projects) > 0 && !slices.Contains(r.opts.Projects, p) {
			continue
		}
		out = append(out, p)
		stale += n
	}
	ru.res.Stale = int(stale) // #nosec G115 -- a count of rows
	r.metrics.stale.Set(float64(stale))
	if stale > 0 {
		r.logger.WarnContext(ru.ctx, "llm reconcile: calls pending for more than a day", "calls", stale)
	}
	return out, rows.Err()
}

// serveProject processes up to ProjectPages pages of one project from its
// cursor; at the end of its calls the cursor goes back to the start.
func (ru *run) serveProject(project uuid.UUID) {
	r := ru.r
	for range r.opts.ProjectPages {
		if ru.res.Infra != nil || !ru.pageAllowed() {
			return
		}
		r.mu.Lock()
		cur := r.cursors[project]
		r.mu.Unlock()
		page, err := r.readPending(ru, project, cur)
		if err != nil {
			ru.res.Infra = err
			return
		}
		ru.pages++
		if len(page) > 0 {
			ru.process(page)
		}
		if ru.res.Infra != nil {
			return // retry this page next run
		}
		r.mu.Lock()
		if len(page) < r.opts.PageRows {
			delete(r.cursors, project)
		} else {
			last := page[len(page)-1]
			r.cursors[project] = cursor{trace: last.TraceID, span: last.SpanID}
		}
		r.mu.Unlock()
		if len(page) < r.opts.PageRows {
			return
		}
	}
}

const pendingColumns = `project_id, app_id, environment, timestamp, trace_id, span_id, parent_span_id, response_id, provider,
	request_model, response_model, operation, pricing_tier, service_tier, input_tokens, cache_read_tokens,
	cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, audio_in_tokens, audio_out_tokens,
	image_in_tokens, units, unit_kind, provider_cost_nusd, status, error_type, finish_reason, attempt, streaming,
	usage_estimated, duration_ms, ttft_ms, agent_name, conversation_id, tool_calls, capture_layer, sdk_name, release,
	received_at`

// pendingPageQuery reads one project's next page in sort-key order. The
// cursor is spelled out so the primary key prunes (EXPLAIN in the tests).
const pendingPageQuery = `SELECT ` + pendingColumns + `, attempts, version FROM api_llm_calls_pending FINAL
	WHERE project_id = toUUID(?) AND (trace_id > ? OR (trace_id = ? AND span_id > ?))
	AND moved = 0 AND received_at <= fromUnixTimestamp64Milli(?, 'UTC') AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
	ORDER BY trace_id, span_id LIMIT ?`

func (r *Reconciler) readPending(ru *run, project uuid.UUID, cur cursor) ([]pendingRow, error) {
	qctx, cancel := ru.query()
	defer cancel()
	rows, err := r.ch.Query(qctx, pendingPageQuery, project.String(), cur.trace, cur.trace, cur.span,
		ru.now.Add(-Grace).UnixMilli(), ru.now.Add(-ReadAge).UnixMilli(), r.opts.PageRows)
	if err != nil {
		return nil, fmt.Errorf("read pending llm calls: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []pendingRow
	for rows.Next() {
		var (
			p                    pendingRow
			streaming, estimated uint8
		)
		if err := rows.Scan(&p.ProjectID, &p.AppID, &p.Environment, &p.Timestamp, &p.TraceID, &p.SpanID, &p.ParentSpanID,
			&p.ResponseID, &p.Provider, &p.RequestModel, &p.ResponseModel, &p.Operation, &p.PricingTier, &p.ServiceTier,
			&p.InputTokens, &p.CacheRead, &p.CacheWrite5m, &p.CacheWrite1h, &p.OutputTokens, &p.ReasoningTokens,
			&p.AudioIn, &p.AudioOut, &p.ImageIn, &p.Units, &p.UnitKind, &p.ProviderCostNUSD, &p.Status, &p.ErrorType,
			&p.FinishReason, &p.Attempt, &streaming, &estimated, &p.DurationMs, &p.TTFTMs, &p.AgentName,
			&p.ConversationID, &p.ToolCalls, &p.CaptureLayer, &p.SDKName, &p.Release, &p.ReceivedAt,
			&p.attempts, &p.version); err != nil {
			return nil, fmt.Errorf("scan pending llm call: %w", err)
		}
		p.Streaming, p.UsageEstimated = streaming == 1, estimated == 1
		p.Timestamp, p.ReceivedAt = p.Timestamp.UTC(), p.ReceivedAt.UTC()
		out = append(out, p)
	}
	return out, rows.Err()
}

// process moves what it can of calls (one project's), bisecting on a
// failure that is not infrastructure until single calls are isolated.
func (ru *run) process(calls []pendingRow) {
	// Calls that already failed PoisonAfter times are settled on their own.
	var fresh, poisoned []pendingRow
	for _, c := range calls {
		if c.attempts >= PoisonAfter-1 {
			poisoned = append(poisoned, c)
		} else {
			fresh = append(fresh, c)
		}
	}
	ru.bisect(fresh, false)
	for _, c := range poisoned {
		if ru.res.Infra != nil {
			return
		}
		ru.bisect([]pendingRow{c}, false)
	}
}

func (ru *run) bisect(calls []pendingRow, quarantine bool) {
	if len(calls) == 0 || ru.res.Infra != nil {
		return
	}
	if ru.ctx.Err() != nil {
		ru.res.Infra = ru.ctx.Err()
		return
	}
	res, marks, err := ru.tryMove(calls, quarantine)
	if err == nil {
		ru.add(res)
		ru.marks = append(ru.marks, marks...)
		return
	}
	if isInfra(err) {
		ru.res.Infra = err
		return
	}
	if len(calls) == 1 {
		ru.suspects = append(ru.suspects, suspect{row: calls[0], err: err})
		return
	}
	mid := len(calls) / 2
	ru.bisect(calls[:mid], quarantine)
	ru.bisect(calls[mid:], quarantine)
}

func (ru *run) add(o Result) {
	ru.res.Linked += o.Linked
	ru.res.Unlinked += o.Unlinked
	ru.res.Aged += o.Aged
	ru.res.Duplicates += o.Duplicates
	ru.res.Waiting += o.Waiting
	m := ru.r.metrics.moved
	m.WithLabelValues("linked").Add(float64(o.Linked))
	m.WithLabelValues("unlinked").Add(float64(o.Unlinked))
	m.WithLabelValues("aged").Add(float64(o.Aged))
	m.WithLabelValues("duplicate").Add(float64(o.Duplicates))
}

// settleSuspects counts an attempt against each call that failed on its
// own, but only when the store took other writes this run (otherwise the
// failure is the store's, not the call's). A call at PoisonAfter attempts
// is moved unattributed without its trace; if that fails too it goes to
// api_llm_calls_dead with its error.
func (ru *run) settleSuspects() {
	ru.res.Suspects = len(ru.suspects)
	if len(ru.suspects) == 0 || ru.res.Infra != nil || !ru.wrote {
		return
	}
	var dead []deadRow
	for _, s := range ru.suspects {
		n := s.row.attempts + 1
		ru.res.Attempts++
		ru.r.metrics.poison.WithLabelValues("attempt").Inc()
		if n < PoisonAfter {
			ru.marks = append(ru.marks, mark{row: s.row, attempts: n})
			continue
		}
		// Last chance: alone and without its trace, through the same dedupe.
		if ru.ctx.Err() == nil {
			res, marks, err := ru.tryMove([]pendingRow{s.row}, true)
			if err == nil {
				ru.add(res)
				ru.marks = append(ru.marks, marks...)
				ru.r.metrics.poison.WithLabelValues("moved_unattributed").Inc()
				continue
			}
			if isInfra(err) {
				ru.marks = append(ru.marks, mark{row: s.row, attempts: n})
				continue
			}
			s.err = err
		}
		dead = append(dead, deadRow{row: s.row, attempts: n, err: s.err.Error()})
	}
	if len(dead) == 0 {
		return
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ru.ctx), ru.r.opts.QueryTimeout)
	defer cancel()
	if err := ru.r.dead(wctx, dead); err != nil {
		// Kept pending at PoisonAfter attempts: the next run tries again.
		ru.r.logger.Error("llm reconcile: dead-letter write failed, calls stay pending", "calls", len(dead), "error", err)
		for _, d := range dead {
			ru.marks = append(ru.marks, mark{row: d.row, attempts: d.attempts})
		}
		return
	}
	for _, d := range dead {
		ru.res.DeadLetters++
		ru.r.metrics.poison.WithLabelValues("dead_letter").Inc()
		ru.r.logger.Error("llm reconcile: call kept in api_llm_calls_dead", "project", d.row.ProjectID,
			"trace_id", d.row.TraceID, "span_id", d.row.SpanID, "attempts", d.attempts, "error", d.err)
		ru.marks = append(ru.marks, mark{row: d.row, attempts: d.attempts, moved: true})
	}
}

// tryMove decides calls and inserts their moves. quarantine moves them
// unattributed without reading their traces (still through the dedupe).
func (ru *run) tryMove(calls []pendingRow, quarantine bool) (Result, []mark, error) {
	var (
		res   Result
		marks []mark
		move  []pipeline.LlmCallRow
	)
	project := calls[0].ProjectID
	qctx, cancel := ru.query()
	defer cancel()
	have, err := ru.r.stored(qctx, project, calls)
	if err != nil {
		return Result{}, nil, err
	}
	var traces map[string]*trace
	if !quarantine {
		if traces, err = ru.r.load(qctx, project, calls); err != nil {
			return Result{}, nil, err
		}
	}
	// Reports with a provider response id first: of two reports of one call,
	// the one that names the response is kept.
	ordered := slices.Clone(calls)
	slices.SortStableFunc(ordered, func(a, b pendingRow) int {
		if (a.ResponseID == "") != (b.ResponseID == "") {
			if a.ResponseID != "" {
				return -1
			}
			return 1
		}
		return a.Timestamp.Compare(b.Timestamp)
	})
	for _, c := range ordered {
		if have.contains(c.LlmPendingRow) {
			res.Duplicates++
			marks = append(marks, mark{row: c, attempts: c.attempts, moved: true})
			continue
		}
		var (
			row    pipeline.LlmCallRow
			linked bool
		)
		aged := ru.now.Sub(c.Timestamp) >= AgeOut
		if quarantine {
			row = c.LlmCallRow
			row.Attribution = "none"
		} else {
			var req request
			var open bool
			row, req, linked, open = link(c.LlmPendingRow, traces[c.TraceID])
			if !aged && !ready(c, req, linked, open, ru.now) {
				res.Waiting++
				continue
			}
		}
		if linked {
			res.Linked++
		} else {
			res.Unlinked++
		}
		if aged {
			res.Aged++
		}
		move = append(move, row)
		marks = append(marks, mark{row: c, attempts: c.attempts, moved: true})
		have.add(stored{traceID: c.TraceID, spanID: c.SpanID, responseID: c.ResponseID, requestModel: c.RequestModel,
			responseModel: c.ResponseModel, layer: c.CaptureLayer, at: c.Timestamp})
	}
	if len(move) > 0 {
		if err := ru.r.insert(qctx, project, move); err != nil {
			return Result{}, nil, fmt.Errorf("insert reconciled llm calls: %w", err)
		}
		ru.wrote = true
	}
	return res, marks, nil
}

// ready reports whether a call may move now: a linked call a minute after
// its request ended; an unlinked one Timeout after it ended or arrived
// (whichever is later), or, while a span above it is still open, up to
// OpenCap after it started.
func ready(c pendingRow, req request, linked, open bool, now time.Time) bool {
	if linked {
		return !now.Before(req.end().Add(LinkGrace))
	}
	ended := c.Timestamp.Add(time.Duration(c.DurationMs * float64(time.Millisecond)))
	done := c.ReceivedAt
	if ended.After(done) {
		done = ended
	}
	deadline := done.Add(Timeout)
	if open && c.Timestamp.Add(OpenCap).After(deadline) {
		deadline = c.Timestamp.Add(OpenCap)
	}
	return !now.Before(deadline)
}

// mark is a new version of a pending row: an attempt counted, or moved.
type mark struct {
	row      pendingRow
	attempts uint8
	moved    bool
}

const markColumns = pendingColumns + `, attempts, moved, version`

// writeMarks writes the run's marks, one day (partition) at a time, with
// their own deadline so a cancelled run still records its progress. A lost
// mark is harmless: the next run finds the call stored and marks it then.
func (ru *run) writeMarks() {
	if len(ru.marks) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ru.ctx), ru.r.opts.QueryTimeout)
	defer cancel()
	version := uint64(ru.r.now().UnixMilli()) // #nosec G115 -- a clock after 1970
	byDay := map[string][]mark{}
	var days []string
	for _, m := range ru.marks {
		d := m.row.Timestamp.Format(time.DateOnly)
		if _, ok := byDay[d]; !ok {
			days = append(days, d)
		}
		byDay[d] = append(byDay[d], m)
	}
	for _, d := range days {
		if err := ru.r.writeMarkBatch(ctx, byDay[d], version); err != nil {
			ru.r.logger.WarnContext(ctx, "llm reconcile: marking pending calls failed; the next run re-checks them",
				"calls", len(byDay[d]), "error", err)
		}
	}
}

func (r *Reconciler) writeMarkBatch(ctx context.Context, marks []mark, version uint64) error {
	batch, err := r.ch.PrepareBatch(ctx, `INSERT INTO api_llm_calls_pending (`+markColumns+`)`)
	if err != nil {
		return err
	}
	for _, m := range marks {
		p := m.row
		if err := batch.Append(p.ProjectID, p.AppID, p.Environment, p.Timestamp, p.TraceID, p.SpanID, p.ParentSpanID,
			p.ResponseID, p.Provider, p.RequestModel, p.ResponseModel, p.Operation, p.PricingTier, p.ServiceTier,
			p.InputTokens, p.CacheRead, p.CacheWrite5m, p.CacheWrite1h, p.OutputTokens, p.ReasoningTokens,
			p.AudioIn, p.AudioOut, p.ImageIn, p.Units, p.UnitKind, p.ProviderCostNUSD, p.Status, p.ErrorType,
			p.FinishReason, p.Attempt, boolUInt8(p.Streaming), boolUInt8(p.UsageEstimated), p.DurationMs, p.TTFTMs,
			p.AgentName, p.ConversationID, nonNil(p.ToolCalls), p.CaptureLayer, p.SDKName, p.Release, p.ReceivedAt,
			m.attempts, boolUInt8(m.moved), max(version, p.version+1)); err != nil {
			_ = batch.Abort()
			return err
		}
	}
	return batch.Send()
}

// deadRow is a call the job could not store on its own.
type deadRow struct {
	row      pendingRow
	attempts uint8
	err      string
}

func (r *Reconciler) writeDead(ctx context.Context, rows []deadRow) error {
	batch, err := r.ch.PrepareBatch(ctx, `INSERT INTO api_llm_calls_dead (project_id, app_id, trace_id, span_id, timestamp,
		received_at, attempts, error, call, dead_at)`)
	if err != nil {
		return err
	}
	now := r.now().UTC()
	for _, d := range rows {
		body, _ := json.Marshal(d.row.LlmPendingRow)
		if err := batch.Append(d.row.ProjectID, d.row.AppID, d.row.TraceID, d.row.SpanID, d.row.Timestamp, d.row.ReceivedAt,
			d.attempts, d.err, string(body), now); err != nil {
			_ = batch.Abort()
			return err
		}
	}
	return batch.Send()
}

func boolUInt8(b bool) uint8 {
	if b {
		return 1
	}
	return 0
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// request is an api_requests row a call can be linked to.
type request struct {
	spanID, method, path, consumerID, consumerName, consumerGroup string
	appID                                                         uuid.UUID
	at                                                            time.Time
	durationMs                                                    float64
}

func (q request) endpoint() string { return q.method + " " + q.path }

func (q request) end() time.Time {
	return q.at.Add(time.Duration(q.durationMs * float64(time.Millisecond)))
}

// span is what the tree walk reads of a stored span.
type span struct{ parent, kind, agent string }

// trace is one project's view of one trace. A read cut at its per-trace cap
// sets the matching truncated flag: links then rest on the span tree alone.
type trace struct {
	requests       []request          // by start
	bySpan         map[string]request // request span id -> request
	spans          map[string]span    // span id -> span
	reqsTruncated  bool
	spansTruncated bool
}

// link attributes a call to the request it provably belongs to: the
// nearest request above it in the span tree, else (when every request of
// the trace was read) a request of the same app that was running when the
// call started (the latest such). Anything else proves nothing: the call
// stays unlinked and never gets a consumer. open reports a span above the
// call that is not stored yet (its request may still be running).
func link(c pipeline.LlmPendingRow, t *trace) (row pipeline.LlmCallRow, req request, linked, open bool) {
	row = c.LlmCallRow
	row.Attribution = "none"
	if t == nil {
		return row, request{}, false, c.ParentSpanID != ""
	}
	if row.AgentName == "" {
		row.AgentName = t.agentAbove(c.ParentSpanID)
	}
	req, linked, open = t.requestAbove(c.ParentSpanID)
	if !linked && !t.reqsTruncated {
		req, linked = t.running(c.AppID, c.Timestamp)
	}
	if !linked {
		return row, request{}, false, open
	}
	row.Attribution = "request"
	if req.appID != c.AppID {
		row.Attribution = "propagated"
	}
	row.Method, row.Path = req.method, req.path
	row.ConsumerID, row.ConsumerName, row.ConsumerGroup = req.consumerID, req.consumerName, req.consumerGroup
	if root, ok := t.rootAbove(req); ok {
		row.RootEndpoint = root.endpoint()
	}
	return row, req, true, open
}

// walk visits the span ids from id up to the root, bounded against cycles;
// it reports whether it stopped at a span that is not stored.
func (t *trace) walk(id string, visit func(id string) bool) (missing bool) {
	for range treeDepth {
		if id == "" || visit(id) {
			return false
		}
		sp, ok := t.spans[id]
		if !ok {
			return true
		}
		id = sp.parent
	}
	return false
}

func (t *trace) requestAbove(id string) (request, bool, bool) {
	var found request
	ok := false
	missing := t.walk(id, func(id string) bool {
		found, ok = t.bySpan[id]
		return ok
	})
	return found, ok, missing && !ok
}

func (t *trace) agentAbove(id string) string {
	agent := ""
	t.walk(id, func(id string) bool {
		if sp := t.spans[id]; sp.kind == "agent" && sp.agent != "" {
			agent = sp.agent
			return true
		}
		return false
	})
	return agent
}

// running is the latest request of app in the trace that had started and
// not yet ended when the call started.
func (t *trace) running(app uuid.UUID, at time.Time) (request, bool) {
	var found *request
	for i := range t.requests {
		q := &t.requests[i]
		if q.appID == app && !q.at.After(at) && !at.After(q.end()) {
			found = q
		}
	}
	if found == nil {
		return request{}, false
	}
	return *found, true
}

// rootAbove is the topmost request above req in the span tree; ok is false
// when req is the root or the tree does not reach further.
func (t *trace) rootAbove(req request) (request, bool) {
	var top request
	found := false
	if sp, ok := t.spans[req.spanID]; ok {
		t.walk(sp.parent, func(id string) bool {
			if q, ok := t.bySpan[id]; ok {
				top, found = q, true
			}
			return false
		})
	}
	return top, found
}

// stored is a call already in api_llm_calls, for dedupe.
type stored struct {
	traceID, spanID, responseID, requestModel, responseModel, layer string
	at                                                              time.Time
	paired                                                          bool // matched one pending call by time
}

// storedCalls indexes the calls already in api_llm_calls (and those moved
// earlier in the same decision).
type storedCalls struct {
	keys    map[string]bool      // trace/span
	resps   map[string]bool      // trace/response id
	byTrace map[string][]*stored // calls of other layers, for the time fallback
}

func newStoredCalls() *storedCalls {
	return &storedCalls{keys: map[string]bool{}, resps: map[string]bool{}, byTrace: map[string][]*stored{}}
}

func (s *storedCalls) add(c stored) {
	s.keys[c.traceID+"/"+c.spanID] = true
	if c.responseID != "" {
		s.resps[c.traceID+"/"+c.responseID] = true
	}
	if c.layer != "otel" {
		s.byTrace[c.traceID] = append(s.byTrace[c.traceID], &c)
	}
}

// contains reports whether the call is stored already: the same span, the
// same provider response in the same trace (a self-hosted server reuses ids
// across traces), or a call another layer (the SDK's client or HTTP
// capture) recorded with the same model in the same trace within
// SameCallWindow, when the two do not name different responses. A time
// match consumes the stored call, so N parallel calls pair one to one; two
// framework calls are never matched by time.
func (s *storedCalls) contains(c pipeline.LlmPendingRow) bool {
	if s.keys[c.TraceID+"/"+c.SpanID] || (c.ResponseID != "" && s.resps[c.TraceID+"/"+c.ResponseID]) {
		return true
	}
	if c.CaptureLayer != "otel" {
		return false
	}
	var best *stored
	var bestD time.Duration
	for _, o := range s.byTrace[c.TraceID] {
		if o.paired || (c.ResponseID != "" && o.responseID != "" && c.ResponseID != o.responseID) || !sameModel(c, o) {
			continue
		}
		d := c.Timestamp.Sub(o.at)
		if d < 0 {
			d = -d
		}
		if d <= SameCallWindow && (best == nil || d < bestD) {
			best, bestD = o, d
		}
	}
	if best == nil {
		return false
	}
	best.paired = true
	return true
}

func sameModel(c pipeline.LlmPendingRow, o *stored) bool {
	for _, a := range []string{c.RequestModel, c.ResponseModel} {
		if a != "" && (a == o.requestModel || a == o.responseModel) {
			return true
		}
	}
	return false
}

func chunks[T any](ids []T, n int) [][]T {
	var out [][]T
	for len(ids) > n {
		out = append(out, ids[:n])
		ids = ids[n:]
	}
	if len(ids) > 0 {
		out = append(out, ids)
	}
	return out
}

// window is the time range the reads of calls cover (for partition pruning).
func window(calls []pendingRow) (int64, int64) {
	from, to := calls[0].Timestamp, calls[0].Timestamp
	for _, c := range calls {
		if c.Timestamp.Before(from) {
			from = c.Timestamp
		}
		if c.Timestamp.After(to) {
			to = c.Timestamp
		}
	}
	return from.Add(-traceWindow).UnixMilli(), to.Add(traceWindow).UnixMilli()
}

// strictCtx fails a read past the row cap instead of cutting it.
func strictCtx(ctx context.Context) context.Context {
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time": 30, "max_result_rows": 500_000, "result_overflow_mode": "throw",
	}))
}

// loadStored reads the stored calls the pending ones could be: by their
// exact keys (trace and span; trace and response id), and the calls other
// layers recorded in their traces for the time fallback, ordered and capped
// per trace. A trace whose read was cut is re-read around each pending call
// (SameCallWindow), so absence is never concluded from a cut read.
func (r *Reconciler) loadStored(ctx context.Context, project uuid.UUID, calls []pendingRow) (*storedCalls, error) {
	ctx = strictCtx(ctx)
	have := newStoredCalls()
	fromMs, toMs := window(calls)
	scan := func(q string, args ...any) (map[string]int, error) {
		rows, err := r.ch.Query(ctx, q, args...)
		if err != nil {
			return nil, fmt.Errorf("read stored llm calls: %w", err)
		}
		defer func() { _ = rows.Close() }()
		perTrace := map[string]int{}
		for rows.Next() {
			var s stored
			if err := rows.Scan(&s.traceID, &s.spanID, &s.responseID, &s.requestModel, &s.responseModel, &s.layer, &s.at); err != nil {
				return nil, fmt.Errorf("scan stored llm call: %w", err)
			}
			s.at = s.at.UTC()
			have.add(s)
			perTrace[s.traceID]++
		}
		return perTrace, rows.Err()
	}
	const cols = `SELECT trace_id, span_id, response_id, request_model, response_model, capture_layer, timestamp FROM api_llm_calls
		WHERE project_id = ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC') AND timestamp < fromUnixTimestamp64Milli(?, 'UTC') AND `
	for _, part := range chunks(calls, keyChunk) {
		traces, spanKeys, respKeys := []string{}, []string{}, []string{""}
		seen := map[string]bool{}
		for _, c := range part {
			if !seen[c.TraceID] {
				seen[c.TraceID] = true
				traces = append(traces, c.TraceID)
			}
			spanKeys = append(spanKeys, c.key())
			if c.ResponseID != "" {
				respKeys = append(respKeys, c.TraceID+"/"+c.ResponseID)
			}
		}
		if _, err := scan(cols+`trace_id IN ? AND (concat(trace_id, '/', span_id) IN ?
			OR (response_id != '' AND concat(trace_id, '/', response_id) IN ?))`,
			project, fromMs, toMs, traces, spanKeys, respKeys); err != nil {
			return nil, err
		}
		perTrace, err := scan(cols+`trace_id IN ? AND capture_layer != 'otel'
			ORDER BY trace_id, timestamp, span_id LIMIT ? BY trace_id`, project, fromMs, toMs, traces, r.opts.StoredPerKey)
		if err != nil {
			return nil, err
		}
		for _, c := range part {
			if perTrace[c.TraceID] < r.opts.StoredPerKey {
				continue
			}
			// Cut: read exactly the calls around this one.
			from := c.Timestamp.Add(-SameCallWindow).UnixMilli()
			to := c.Timestamp.Add(SameCallWindow).UnixMilli() + 1
			if _, err := scan(cols+`trace_id = ? AND capture_layer != 'otel'`, project, from, to, c.TraceID); err != nil {
				return nil, err
			}
		}
	}
	return have, nil
}

// loadTraces reads the requests and spans of the calls' traces, ordered and
// capped per trace (a cut read marks the trace truncated).
func (r *Reconciler) loadTraces(ctx context.Context, project uuid.UUID, calls []pendingRow) (map[string]*trace, error) {
	ctx = strictCtx(ctx)
	var traceIDs []string
	seen := map[string]bool{}
	for _, c := range calls {
		if !seen[c.TraceID] {
			seen[c.TraceID] = true
			traceIDs = append(traceIDs, c.TraceID)
		}
	}
	fromMs, toMs := window(calls)
	traces := map[string]*trace{}
	get := func(id string) *trace {
		t, ok := traces[id]
		if !ok {
			t = &trace{bySpan: map[string]request{}, spans: map[string]span{}}
			traces[id] = t
		}
		return t
	}
	for _, ids := range chunks(traceIDs, keyChunk) {
		rows, err := r.ch.Query(ctx, `SELECT trace_id, span_id, app_id, method, path, consumer_id, consumer_name,
			toString(consumer_group), timestamp, response_time_ms FROM api_requests
			WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
			AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
			ORDER BY trace_id, timestamp, span_id LIMIT ? BY trace_id`, project, ids, fromMs, toMs, r.opts.ReqsPerTrace)
		if err != nil {
			return nil, fmt.Errorf("read requests: %w", err)
		}
		for rows.Next() {
			var (
				traceID string
				q       request
			)
			if err := rows.Scan(&traceID, &q.spanID, &q.appID, &q.method, &q.path, &q.consumerID, &q.consumerName,
				&q.consumerGroup, &q.at, &q.durationMs); err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("scan request: %w", err)
			}
			q.at = q.at.UTC()
			t := get(traceID)
			t.requests = append(t.requests, q)
			if q.spanID != "" {
				t.bySpan[q.spanID] = q
			}
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("read requests: %w", err)
		}
	}
	for _, ids := range chunks(traceIDs, spanChunk) {
		rows, err := r.ch.Query(ctx, `SELECT trace_id, span_id, parent_span_id, attributes['apilens.ai.kind'],
			attributes['apilens.ai.agent'] FROM api_spans
			WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
			AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
			ORDER BY trace_id, timestamp, span_id LIMIT ? BY trace_id`, project, ids, fromMs, toMs, r.opts.SpansPerTrace)
		if err != nil {
			return nil, fmt.Errorf("read spans: %w", err)
		}
		counts := map[string]int{}
		for rows.Next() {
			var traceID, spanID string
			var sp span
			if err := rows.Scan(&traceID, &spanID, &sp.parent, &sp.kind, &sp.agent); err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("scan span: %w", err)
			}
			get(traceID).spans[spanID] = sp
			counts[traceID]++
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("read spans: %w", err)
		}
		for id, n := range counts {
			if n >= r.opts.SpansPerTrace {
				get(id).spansTruncated = true
			}
		}
	}
	for _, t := range traces {
		slices.SortStableFunc(t.requests, func(a, b request) int { return a.at.Compare(b.at) })
		if len(t.requests) >= r.opts.ReqsPerTrace {
			t.reqsTruncated = true
		}
	}
	return traces, nil
}

// Worker works Args.
type Worker struct {
	river.WorkerDefaults[Args]
	r      *Reconciler
	logger *slog.Logger
}

// NewWorker returns the reconcile worker.
func NewWorker(r *Reconciler, logger *slog.Logger) *Worker {
	return &Worker{r: r, logger: logger}
}

// Timeout keeps one run inside its period.
func (*Worker) Timeout(*river.Job[Args]) time.Duration { return Interval }

// Work reconciles the pending calls, then attributes the queued spans. An
// infrastructure failure is logged and metered, not returned: the next
// period's run is the retry.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error {
	res, err := w.r.Run(ctx)
	if res.Linked+res.Unlinked+res.Duplicates+res.Suspects > 0 {
		w.logger.DebugContext(ctx, "llm calls reconciled", "linked", res.Linked, "unlinked", res.Unlinked, "aged", res.Aged,
			"duplicates", res.Duplicates, "waiting", res.Waiting, "suspects", res.Suspects, "dead_letters", res.DeadLetters)
	}
	if err != nil {
		return err
	}
	// The LLM calls come first and keep their whole budget; the spans get
	// what is left of the period.
	sres, err := w.r.AttributeSpans(ctx)
	if sres.Linked+sres.Unlinked+sres.Summaries > 0 {
		w.logger.DebugContext(ctx, "spans attributed", "linked", sres.Linked, "unlinked", sres.Unlinked,
			"waiting", sres.Waiting, "summaries", sres.Summaries)
	}
	return err
}
