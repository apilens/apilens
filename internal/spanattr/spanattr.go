package spanattr

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"
)

const (
	// Interval is how often the job runs.
	Interval = time.Minute
	// Timeout is how long after its arrival a span the tree does not link
	// waits before a running request is taken, or it is settled as 'none'.
	Timeout = 10 * time.Minute
	// Grace lets the request rows of a span's batch be stored first.
	Grace = 30 * time.Second
	// ReadAge is the oldest queued span read.
	ReadAge = 8 * 24 * time.Hour

	keyChunk    = 500 // trace ids per IN list
	spanChunk   = 100 // traces per span read
	traceWindow = 6 * time.Hour
	treeDepth   = 256
)

// Options tune an Attributor; tests shrink them.
type Options struct {
	PageRows      int           // queued spans read per page
	ProjectPages  int           // pages per project per run
	MaxPages      int           // pages per run (0: no limit but time)
	PageReserve   time.Duration // no page starts with less than this left
	QueryTimeout  time.Duration // per read
	SpansPerTrace int           // spans read per trace
	ReqsPerTrace  int           // requests read per trace
	SpanBudget    time.Duration // a run starts no page after this
	// Projects, when set, limits the job to these projects (tests sharing
	// one ClickHouse).
	Projects []uuid.UUID
}

// DefaultOptions are the production limits.
func DefaultOptions() Options {
	return Options{PageRows: 5000, ProjectPages: 4, PageReserve: 10 * time.Second, QueryTimeout: 20 * time.Second,
		SpansPerTrace: 2000, ReqsPerTrace: 50, SpanBudget: 40 * time.Second}
}

// Args is the periodic attribution job.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "trace.attribution" }

// InsertOpts never retries a run: the next period's run picks up where it
// left off, and a retry could overlap it.
func (Args) InsertOpts() river.InsertOpts { return river.InsertOpts{MaxAttempts: 1} }

// Metrics are the job's Prometheus series.
type Metrics struct {
	spans     *prometheus.CounterVec
	summaries prometheus.Counter
	spanInfra prometheus.Counter
}

// NewMetrics registers the job's series on reg (nil: unregistered).
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		spans: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "apilens_trace_attribution_spans_total",
			Help: "Spans that arrived without a request and were settled by the attribution job, by outcome (linked, unlinked)."}, []string{"outcome"}),
		summaries: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_trace_attribution_summaries_total",
			Help: "Estimated dependency summaries written from spans (a request is counted each time its summary is rewritten)."}),
		spanInfra: prometheus.NewCounter(prometheus.CounterOpts{Name: "apilens_trace_attribution_infra_failures_total",
			Help: "Span attribution phases ended early by an infrastructure failure; the spans stay queued."}),
	}
	if reg != nil {
		reg.MustRegister(m.spans, m.summaries, m.spanInfra)
	}
	return m
}

// cursor is where a project's next page starts.
type cursor struct{ trace, span string }

// Attributor attributes queued spans.
type Attributor struct {
	ch      driver.Conn
	pool    *pgxpool.Pool // nil: no lock (tests)
	logger  *slog.Logger
	metrics *Metrics
	opts    Options
	now     func() time.Time

	mu          sync.Mutex
	spanRR      int                  // next project to serve, round-robin
	spanCursors map[uuid.UUID]cursor // where each project's next page starts
}

// New returns an Attributor over conn, locking through pool.
func New(conn driver.Conn, pool *pgxpool.Pool, logger *slog.Logger, metrics *Metrics) *Attributor {
	if metrics == nil {
		metrics = NewMetrics(nil)
	}
	return &Attributor{ch: conn, pool: pool, logger: logger, metrics: metrics, opts: DefaultOptions(), now: time.Now,
		spanCursors: map[uuid.UUID]cursor{}}
}

// WithClock sets the clock (tests).
func (r *Attributor) WithClock(now func() time.Time) *Attributor {
	r.now = now
	return r
}

// WithOptions sets the limits (tests).
func (r *Attributor) WithOptions(o Options) *Attributor {
	r.opts = o
	return r
}

// request is an api_requests row a span can be linked to.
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
type span struct{ parent string }

// trace is one project's view of one trace. A read cut at its per-trace cap
// sets the matching truncated flag: links then rest on the span tree alone.
type trace struct {
	requests       []request          // by start
	bySpan         map[string]request // request span id -> request
	spans          map[string]span    // span id -> span
	reqsTruncated  bool
	spansTruncated bool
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

// running is the latest request of app in the trace that had started and
// not yet ended when the span started.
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

// strictCtx fails a read past the row cap instead of cutting it.
func strictCtx(ctx context.Context) context.Context {
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time": 30, "max_result_rows": 500_000, "result_overflow_mode": "throw",
	}))
}

// Worker works Args.
type Worker struct {
	river.WorkerDefaults[Args]
	r      *Attributor
	logger *slog.Logger
}

// NewWorker returns the attribution worker.
func NewWorker(r *Attributor, logger *slog.Logger) *Worker {
	return &Worker{r: r, logger: logger}
}

// Timeout keeps one run inside its period.
func (*Worker) Timeout(*river.Job[Args]) time.Duration { return Interval }

// Work attributes the queued spans. An infrastructure failure is logged and
// metered, not returned: the next period's run is the retry.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error {
	res, err := w.r.AttributeSpans(ctx)
	if res.Linked+res.Unlinked+res.Summaries > 0 {
		w.logger.DebugContext(ctx, "spans attributed", "linked", res.Linked, "unlinked", res.Unlinked,
			"waiting", res.Waiting, "summaries", res.Summaries)
	}
	return err
}

func boolUInt8(b bool) uint8 {
	if b {
		return 1
	}
	return 0
}
