// Package llmreconcile links LLM calls that frameworks reported as spans to
// the requests that made them (ADR 0011, plan P7.3, spec D8).
//
// OTLP GenAI spans carry no endpoint or consumer, and a framework's span can
// arrive before the request row of its trace. Ingest therefore holds the
// calls it derives from them in api_llm_calls_pending. Every 60 s this job
// reads the pending calls and links each one to the request it proves it
// belongs to: the nearest request above it in the span tree, or a request
// of the same app in its trace that was running when the call started. The
// call moves to api_llm_calls with that request's method, path and consumer
// once the request has ended plus LinkGrace (so the SDK's own report of
// the same call, flushed with the request, is stored first and the span is
// dropped as its duplicate). A call with no proven request after 10
// minutes moves as attribution 'none', with no consumer. root_endpoint
// (B7) and a missing agent name come from the span tree only.
//
// Each call reaches api_llm_calls exactly once, so its rollups never count
// it twice:
//   - one runner: a Postgres advisory lock is held for the run, and the job
//     kind is never retried, so runs never overlap;
//   - a call already stored (the same trace and span, the same provider
//     response id, or, against a call the SDK captured, the same model in
//     the same trace within 50 ms) is dropped instead of copied (A16);
//   - a moved call is marked in pending by a newer row version (the table
//     is a ReplacingMergeTree read with FINAL), never by a mutation; a run
//     that stored a call but not its mark drops it as a duplicate next time.
//
// One tenant never stops the others: projects are processed one at a time,
// a failure is counted on the project's rows and the run moves on; rows
// that failed QuarantineAfter times move as 'none' without reads, and rows
// that still cannot be written after DeadAfter attempts are dead-lettered
// (marked, logged, counted). Reads are chunked and bounded per trace.
//
// Throughput: pages of PageRows calls, read in sort-key order, until every
// pending call was seen or RunBudget is spent (the rest waits a minute).
// Each page costs a handful of reads per 500 traces; at a few hundred ms a
// page that is roughly 10k calls per second, far above what the SDKs'
// framework spans produce per install.
package llmreconcile

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/pipeline"
)

const (
	// Interval is how often the job runs.
	Interval = time.Minute
	// Timeout is how long a call waits for a proven request before it is
	// stored unattributed.
	Timeout = 10 * time.Minute
	// Grace lets a call the SDK also reported land first.
	Grace = 30 * time.Second
	// LinkGrace is how long after its request ended a linked call is held,
	// so the SDK's report of the same call (sent with the request) is stored
	// first and the span is dropped as its duplicate.
	LinkGrace = time.Minute
	// SameCallWindow is how close the SDK's report and a span of one call
	// without a shared response id start (spec D7's fallback key).
	SameCallWindow = 50 * time.Millisecond
	// QuarantineAfter is how many failed attempts move a call as 'none'
	// without reading its trace; DeadAfter how many dead-letter it.
	QuarantineAfter = 3
	DeadAfter       = 6
	// PageRows pending calls are read at once; RunBudget bounds a run.
	PageRows  = 5000
	RunBudget = 45 * time.Second

	traceChunk     = 500  // trace or response ids per IN list
	spanChunk      = 100  // traces per span read
	spansPerTrace  = 2000 // spans read per trace
	reqsPerTrace   = 50   // requests read per trace
	storedPerTrace = 1000 // stored calls read per trace
	traceWindow    = 6 * time.Hour
	maxTreeDepth   = 256
	// lockKey is the Postgres advisory lock of the job ("llmr").
	lockKey = int64(0x6c6c6d72)
)

// Args is the periodic reconcile job.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "llm.reconcile" }

// InsertOpts never retries a run: the next period's run picks up where it
// left off, and a retry could overlap it.
func (Args) InsertOpts() river.InsertOpts { return river.InsertOpts{MaxAttempts: 1} }

// Result counts what one run did.
type Result struct {
	Linked      int  // moved with a request
	Unlinked    int  // moved as attribution 'none' (timed out or quarantined)
	Duplicates  int  // dropped: already stored
	Waiting     int  // left for a later run
	Failed      int  // a read or write failed this run; counted on the rows
	DeadLetters int  // given up on after DeadAfter attempts
	Skipped     bool // another run holds the lock
}

func (r *Result) add(o Result) {
	r.Linked += o.Linked
	r.Unlinked += o.Unlinked
	r.Duplicates += o.Duplicates
	r.Waiting += o.Waiting
	r.Failed += o.Failed
	r.DeadLetters += o.DeadLetters
}

// pendingRow is a pending call with its reconcile state.
type pendingRow struct {
	pipeline.LlmPendingRow
	attempts uint8
	version  uint64
}

// Reconciler moves pending calls.
type Reconciler struct {
	ch     driver.Conn
	pool   *pgxpool.Pool // nil: no lock (tests)
	logger *slog.Logger
	now    func() time.Time
	// Seams for tests: the trace reads and the call writes of a project.
	load   func(ctx context.Context, project uuid.UUID, calls []pendingRow) (map[string]*trace, *storedCalls, error)
	insert func(ctx context.Context, project uuid.UUID, rows []pipeline.LlmCallRow) error
}

// New returns a Reconciler over conn, locking through pool.
func New(conn driver.Conn, pool *pgxpool.Pool, logger *slog.Logger) *Reconciler {
	r := &Reconciler{ch: conn, pool: pool, logger: logger, now: time.Now}
	r.load = r.loadTraces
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

// insertByDay writes rows one day (partition of api_llm_calls) at a time.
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

// Run reconciles the calls pending now. It returns Skipped when another
// run holds the lock.
func (r *Reconciler) Run(ctx context.Context) (Result, error) {
	var res Result
	if r.pool != nil {
		conn, err := r.pool.Acquire(ctx)
		if err != nil {
			return res, fmt.Errorf("llm reconcile lock: %w", err)
		}
		defer conn.Release()
		var ok bool
		if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, lockKey).Scan(&ok); err != nil {
			return res, fmt.Errorf("llm reconcile lock: %w", err)
		}
		if !ok {
			res.Skipped = true
			return res, nil
		}
		defer func() {
			_, _ = conn.Exec(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock($1)`, lockKey)
		}()
	}
	now := r.now().UTC()
	deadline := time.Now().Add(RunBudget)
	ready := now.Add(-Grace).UnixMilli()
	var cur struct {
		project        uuid.UUID
		trace, spanKey string
	}
	for time.Now().Before(deadline) {
		page, err := r.readPending(ctx, ready, cur.project, cur.trace, cur.spanKey)
		if err != nil {
			return res, err
		}
		if len(page) == 0 {
			break
		}
		last := page[len(page)-1]
		cur.project, cur.trace, cur.spanKey = last.ProjectID, last.TraceID, last.SpanID
		res.add(r.reconcilePage(ctx, page, now))
		if len(page) < PageRows {
			break
		}
	}
	return res, nil
}

const pendingColumns = `project_id, app_id, environment, timestamp, trace_id, span_id, parent_span_id, response_id, provider,
	request_model, response_model, operation, pricing_tier, service_tier, input_tokens, cache_read_tokens,
	cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, audio_in_tokens, audio_out_tokens,
	image_in_tokens, units, unit_kind, provider_cost_nusd, status, error_type, finish_reason, attempt, streaming,
	usage_estimated, duration_ms, ttft_ms, agent_name, conversation_id, tool_calls, capture_layer, sdk_name, release,
	received_at`

// readPending reads the next page of pending calls after the cursor, in
// the table's sort order (no offsets: a page never skips or repeats rows).
func (r *Reconciler) readPending(ctx context.Context, readyMs int64, project uuid.UUID, traceID, spanID string) ([]pendingRow, error) {
	rows, err := r.ch.Query(ctx, `SELECT `+pendingColumns+`, attempts, version FROM api_llm_calls_pending FINAL
		WHERE moved = 0 AND received_at <= fromUnixTimestamp64Milli(?, 'UTC') AND (project_id, trace_id, span_id) > (toUUID(?), ?, ?)
		ORDER BY project_id, trace_id, span_id LIMIT ?`, readyMs, project.String(), traceID, spanID, PageRows)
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

// reconcilePage processes a page one project at a time; a project's
// failure is counted on its rows and never stops the others.
func (r *Reconciler) reconcilePage(ctx context.Context, page []pendingRow, now time.Time) Result {
	var res Result
	var marks []mark
	for start := 0; start < len(page); {
		end := start
		for end < len(page) && page[end].ProjectID == page[start].ProjectID {
			end++
		}
		calls := page[start:end]
		pr, pm, err := r.reconcileProject(ctx, calls, now)
		if err != nil {
			r.logger.WarnContext(ctx, "llm reconcile: project failed, counted on its calls",
				"project", calls[0].ProjectID, "calls", len(calls), "error", err)
			pr, pm = r.failed(calls, now)
		}
		res.add(pr)
		marks = append(marks, pm...)
		start = end
	}
	if err := r.writeMarks(ctx, marks); err != nil {
		// The moves stand; the next run finds them stored and marks them then.
		r.logger.WarnContext(ctx, "llm reconcile: marking pending calls failed", "calls", len(marks), "error", err)
	}
	return res
}

// mark is a new version of a pending row: an attempt counted, or moved.
type mark struct {
	row      pendingRow
	attempts uint8
	moved    bool
}

// failed counts a failed attempt on each call, dead-lettering those that
// reached DeadAfter.
func (r *Reconciler) failed(calls []pendingRow, now time.Time) (Result, []mark) {
	var res Result
	marks := make([]mark, 0, len(calls))
	for _, c := range calls {
		res.Failed++
		n := c.attempts + 1
		if n >= DeadAfter {
			res.DeadLetters++
			r.logger.Error("llm reconcile: call dead-lettered after repeated failures",
				"project", c.ProjectID, "trace_id", c.TraceID, "span_id", c.SpanID, "attempts", n)
			marks = append(marks, mark{row: c, attempts: n, moved: true})
			continue
		}
		marks = append(marks, mark{row: c, attempts: n})
	}
	return res, marks
}

// reconcileProject decides and moves one project's calls of the page.
func (r *Reconciler) reconcileProject(ctx context.Context, calls []pendingRow, now time.Time) (Result, []mark, error) {
	var (
		res   Result
		marks []mark
		move  []pipeline.LlmCallRow
		fresh []pendingRow
	)
	// Calls that kept failing move unattributed without reading their trace.
	for _, c := range calls {
		if c.attempts >= QuarantineAfter {
			row := c.LlmCallRow
			row.Attribution = "none"
			move = append(move, row)
			marks = append(marks, mark{row: c, attempts: c.attempts, moved: true})
			res.Unlinked++
			continue
		}
		fresh = append(fresh, c)
	}
	if len(fresh) > 0 {
		traces, have, err := r.load(ctx, calls[0].ProjectID, fresh)
		if err != nil {
			return Result{}, nil, err
		}
		// Reports with a provider response id first: of two reports of one
		// call, the one that names the response is kept.
		slices.SortStableFunc(fresh, func(a, b pendingRow) int {
			if (a.ResponseID == "") != (b.ResponseID == "") {
				if a.ResponseID != "" {
					return -1
				}
				return 1
			}
			return a.Timestamp.Compare(b.Timestamp)
		})
		for _, c := range fresh {
			if have.contains(c.LlmPendingRow) {
				res.Duplicates++
				marks = append(marks, mark{row: c, attempts: c.attempts, moved: true})
				continue
			}
			row, req, linked := link(c.LlmPendingRow, traces[c.TraceID])
			timedOut := now.Sub(c.ReceivedAt) >= Timeout
			switch {
			case linked && now.Before(req.end().Add(LinkGrace)) && !timedOut:
				res.Waiting++ // the SDK's report of it may still be on its way
				continue
			case !linked && !timedOut:
				res.Waiting++
				continue
			case linked:
				res.Linked++
			default:
				res.Unlinked++
			}
			move = append(move, row)
			marks = append(marks, mark{row: c, attempts: c.attempts, moved: true})
			have.add(stored{traceID: c.TraceID, spanID: c.SpanID, responseID: c.ResponseID, requestModel: c.RequestModel,
				responseModel: c.ResponseModel, layer: c.CaptureLayer, at: c.Timestamp})
		}
	}
	if len(move) > 0 {
		if err := r.insert(ctx, calls[0].ProjectID, move); err != nil {
			return Result{}, nil, fmt.Errorf("insert reconciled llm calls: %w", err)
		}
	}
	return res, marks, nil
}

const markColumns = pendingColumns + `, attempts, moved, version`

// writeMarks writes the new versions of the rows, one day (partition) at a
// time. A version is the run's clock in ms, above the row's last one.
func (r *Reconciler) writeMarks(ctx context.Context, marks []mark) error {
	if len(marks) == 0 {
		return nil
	}
	version := uint64(r.now().UnixMilli()) // #nosec G115 -- a clock after 1970
	byDay := map[string][]mark{}
	var days []string
	for _, m := range marks {
		d := m.row.ReceivedAt.Format(time.DateOnly)
		if _, ok := byDay[d]; !ok {
			days = append(days, d)
		}
		byDay[d] = append(byDay[d], m)
	}
	var errs []error
	for _, d := range days {
		batch, err := r.ch.PrepareBatch(ctx, `INSERT INTO api_llm_calls_pending (`+markColumns+`)`)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, m := range byDay[d] {
			p := m.row
			v := max(version, p.version+1)
			if err := batch.Append(p.ProjectID, p.AppID, p.Environment, p.Timestamp, p.TraceID, p.SpanID, p.ParentSpanID,
				p.ResponseID, p.Provider, p.RequestModel, p.ResponseModel, p.Operation, p.PricingTier, p.ServiceTier,
				p.InputTokens, p.CacheRead, p.CacheWrite5m, p.CacheWrite1h, p.OutputTokens, p.ReasoningTokens,
				p.AudioIn, p.AudioOut, p.ImageIn, p.Units, p.UnitKind, p.ProviderCostNUSD, p.Status, p.ErrorType,
				p.FinishReason, p.Attempt, boolUInt8(p.Streaming), boolUInt8(p.UsageEstimated), p.DurationMs, p.TTFTMs,
				p.AgentName, p.ConversationID, nonNil(p.ToolCalls), p.CaptureLayer, p.SDKName, p.Release, p.ReceivedAt,
				m.attempts, boolUInt8(m.moved), v); err != nil {
				_ = batch.Abort()
				errs = append(errs, err)
				break
			}
		}
		if err := batch.Send(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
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

// stored is a call already in api_llm_calls, for dedupe.
type stored struct {
	traceID, spanID, responseID, requestModel, responseModel, layer string
	at                                                              time.Time
}

// trace is one project's view of one trace.
type trace struct {
	requests []request          // by start
	bySpan   map[string]request // request span id -> request
	spans    map[string]span    // span id -> span
}

// link attributes a call to the request it provably belongs to: the
// nearest request above it in the span tree, else a request of the same app
// in the trace that was running when the call started (the latest such).
// Anything else (another app's request, or one that was not running then,
// such as a trace id reused by another consumer) proves nothing: the call
// stays unlinked and never gets a consumer. root_endpoint and the agent
// name come from the span tree only.
func link(c pipeline.LlmPendingRow, t *trace) (pipeline.LlmCallRow, request, bool) {
	row := c.LlmCallRow
	row.Attribution = "none"
	if t == nil {
		return row, request{}, false
	}
	if row.AgentName == "" {
		row.AgentName = t.agentAbove(c.ParentSpanID)
	}
	req, viaTree := t.requestAbove(c.ParentSpanID)
	ok := viaTree
	if !ok {
		req, ok = t.running(c.AppID, c.Timestamp)
	}
	if !ok {
		return row, request{}, false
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
	return row, req, true
}

// walk visits the span ids from id up to the root, bounded against cycles.
func (t *trace) walk(id string, visit func(id string) bool) {
	for range maxTreeDepth {
		if id == "" || visit(id) {
			return
		}
		sp, ok := t.spans[id]
		if !ok {
			return
		}
		id = sp.parent
	}
}

func (t *trace) requestAbove(id string) (request, bool) {
	var found request
	ok := false
	t.walk(id, func(id string) bool {
		found, ok = t.bySpan[id]
		return ok
	})
	return found, ok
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

// storedCalls indexes the calls already in api_llm_calls.
type storedCalls struct {
	keys      map[string]bool
	responses map[string]bool
	byTrace   map[string][]stored
}

func newStoredCalls() *storedCalls {
	return &storedCalls{keys: map[string]bool{}, responses: map[string]bool{}, byTrace: map[string][]stored{}}
}

func (s *storedCalls) add(c stored) {
	s.keys[c.traceID+c.spanID] = true
	if c.responseID != "" {
		s.responses[c.responseID] = true
	}
	s.byTrace[c.traceID] = append(s.byTrace[c.traceID], c)
}

// contains reports whether the call is stored already: the same span, the
// same provider response, or a call another layer (the SDK's client or
// HTTP capture) recorded with the same model in the same trace starting
// within SameCallWindow, when the two do not name different responses. Two
// framework calls are never matched by time: parallel calls are real.
func (s *storedCalls) contains(c pipeline.LlmPendingRow) bool {
	if s.keys[c.TraceID+c.SpanID] || (c.ResponseID != "" && s.responses[c.ResponseID]) {
		return true
	}
	for _, o := range s.byTrace[c.TraceID] {
		if o.layer == c.CaptureLayer || o.layer == "otel" {
			continue
		}
		if c.ResponseID != "" && o.responseID != "" && c.ResponseID != o.responseID {
			continue
		}
		d := c.Timestamp.Sub(o.at)
		if d < 0 {
			d = -d
		}
		if d <= SameCallWindow && sameModel(c, o) {
			return true
		}
	}
	return false
}

func sameModel(c pipeline.LlmPendingRow, o stored) bool {
	for _, a := range []string{c.RequestModel, c.ResponseModel} {
		if a != "" && (a == o.requestModel || a == o.responseModel) {
			return true
		}
	}
	return false
}

func chunks(ids []string, n int) [][]string {
	var out [][]string
	for len(ids) > n {
		out = append(out, ids[:n])
		ids = ids[n:]
	}
	if len(ids) > 0 {
		out = append(out, ids)
	}
	return out
}

// loadTraces reads, for one project's pending calls, their traces' requests
// and spans and the calls of those traces (or responses) already stored.
// Id lists are deduplicated and chunked, and every read is bounded per
// trace, so one huge trace cannot fail the page.
func (r *Reconciler) loadTraces(ctx context.Context, project uuid.UUID, calls []pendingRow) (map[string]*trace, *storedCalls, error) {
	var traceIDs, responses []string
	tset, rset := map[string]bool{}, map[string]bool{}
	from, to := calls[0].Timestamp, calls[0].Timestamp
	for _, c := range calls {
		if !tset[c.TraceID] {
			tset[c.TraceID] = true
			traceIDs = append(traceIDs, c.TraceID)
		}
		if c.ResponseID != "" && !rset[c.ResponseID] {
			rset[c.ResponseID] = true
			responses = append(responses, c.ResponseID)
		}
		if c.Timestamp.Before(from) {
			from = c.Timestamp
		}
		if c.Timestamp.After(to) {
			to = c.Timestamp
		}
	}
	fromMs, toMs := from.Add(-traceWindow).UnixMilli(), to.Add(traceWindow).UnixMilli()
	// Every row counts: a cut read would link a call to the wrong request or
	// store a duplicate, so a read past the cap fails (and is counted).
	qctx := clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time": 30, "max_result_rows": 500_000, "result_overflow_mode": "throw",
	}))
	traces := map[string]*trace{}
	get := func(id string) *trace {
		t, ok := traces[id]
		if !ok {
			t = &trace{bySpan: map[string]request{}, spans: map[string]span{}}
			traces[id] = t
		}
		return t
	}
	for _, ids := range chunks(traceIDs, traceChunk) {
		rows, err := r.ch.Query(qctx, `SELECT trace_id, span_id, app_id, method, path, consumer_id, consumer_name,
			toString(consumer_group), timestamp, response_time_ms FROM api_requests
			WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
			AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
			ORDER BY trace_id, timestamp LIMIT ? BY trace_id`, project, ids, fromMs, toMs, reqsPerTrace)
		if err != nil {
			return nil, nil, fmt.Errorf("read requests: %w", err)
		}
		for rows.Next() {
			var (
				traceID string
				q       request
			)
			if err := rows.Scan(&traceID, &q.spanID, &q.appID, &q.method, &q.path, &q.consumerID, &q.consumerName,
				&q.consumerGroup, &q.at, &q.durationMs); err != nil {
				_ = rows.Close()
				return nil, nil, fmt.Errorf("scan request: %w", err)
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
			return nil, nil, fmt.Errorf("read requests: %w", err)
		}
	}
	for _, ids := range chunks(traceIDs, spanChunk) {
		rows, err := r.ch.Query(qctx, `SELECT trace_id, span_id, parent_span_id, attributes['apilens.ai.kind'],
			attributes['apilens.ai.agent'] FROM api_spans
			WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
			AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
			LIMIT ? BY trace_id`, project, ids, fromMs, toMs, spansPerTrace)
		if err != nil {
			return nil, nil, fmt.Errorf("read spans: %w", err)
		}
		for rows.Next() {
			var traceID, spanID string
			var sp span
			if err := rows.Scan(&traceID, &spanID, &sp.parent, &sp.kind, &sp.agent); err != nil {
				_ = rows.Close()
				return nil, nil, fmt.Errorf("scan span: %w", err)
			}
			get(traceID).spans[spanID] = sp
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, nil, fmt.Errorf("read spans: %w", err)
		}
	}
	have := newStoredCalls()
	readStored := func(cond string, ids []string, perTrace bool) error {
		q := `SELECT trace_id, span_id, response_id, request_model, response_model, capture_layer, timestamp
			FROM api_llm_calls WHERE project_id = ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
			AND timestamp < fromUnixTimestamp64Milli(?, 'UTC') AND ` + cond
		args := []any{project, fromMs, toMs, ids}
		if perTrace {
			q += ` LIMIT ? BY trace_id`
			args = append(args, storedPerTrace)
		}
		rows, err := r.ch.Query(qctx, q, args...)
		if err != nil {
			return fmt.Errorf("read stored llm calls: %w", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var s stored
			if err := rows.Scan(&s.traceID, &s.spanID, &s.responseID, &s.requestModel, &s.responseModel, &s.layer, &s.at); err != nil {
				return fmt.Errorf("scan stored llm call: %w", err)
			}
			s.at = s.at.UTC()
			have.add(s)
		}
		return rows.Err()
	}
	for _, ids := range chunks(traceIDs, traceChunk) {
		if err := readStored(`trace_id IN ?`, ids, true); err != nil {
			return nil, nil, err
		}
	}
	// By response id, for an SDK report on another trace (idx_response_id).
	for _, ids := range chunks(responses, traceChunk) {
		if err := readStored(`response_id IN ?`, ids, false); err != nil {
			return nil, nil, err
		}
	}
	for _, t := range traces {
		slices.SortStableFunc(t.requests, func(a, b request) int { return a.at.Compare(b.at) })
	}
	return traces, have, nil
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

// Work reconciles the pending calls.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error {
	res, err := w.r.Run(ctx)
	if res.Linked+res.Unlinked+res.Duplicates+res.Failed > 0 {
		w.logger.DebugContext(ctx, "llm calls reconciled", "linked", res.Linked, "unlinked", res.Unlinked,
			"duplicates", res.Duplicates, "waiting", res.Waiting, "failed", res.Failed, "dead_letters", res.DeadLetters)
	}
	return err
}
