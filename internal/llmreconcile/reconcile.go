// Package llmreconcile links LLM calls that frameworks reported as spans to
// the requests that made them (ADR 0011, plan P7.3, spec D8).
//
// OTLP GenAI spans carry no endpoint or consumer, and a framework's span can
// arrive before the request row of its trace. Ingest therefore holds the
// calls it derives from them in api_llm_calls_pending. Every 60 s this job
// reads the pending calls, finds each one's request through its trace
// (api_requests on trace_id, the nearest request above the call in the span
// tree, else the trace's request from the same app) and moves the call to
// api_llm_calls with that request's method, path and consumer. A call with
// no request after 10 minutes moves as attribution 'none'. It also fills
// root_endpoint from the trace's root request (B7) and an agent name the
// export did not carry, from the agent spans above the call.
//
// Each call reaches api_llm_calls exactly once, so its rollups never count
// it twice: a call already there (the same trace and span, from a run whose
// delete failed; or the same provider response id, or the same model in the
// same trace within 50 ms, reported by the SDK too, A16) is dropped instead
// of copied. Links are by ids only, never by time (B12); time bounds only
// narrow what ClickHouse reads.
package llmreconcile

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/pipeline"
)

const (
	// Interval is how often the job runs.
	Interval = time.Minute
	// Timeout is how long a call waits for its request before it is stored
	// unattributed.
	Timeout = 10 * time.Minute
	// Grace lets a call the SDK also reported land first, so the SDK's own
	// row (attributed in-process) is the one kept.
	Grace = 30 * time.Second
	// SameCallWindow is how close two reports of one call without a shared
	// response id start (spec D7's fallback key).
	SameCallWindow = 50 * time.Millisecond

	pageRows     = 5000 // pending calls read at once
	maxPages     = 20   // per run; the rest waits for the next
	traceWindow  = 6 * time.Hour
	maxTreeDepth = 256
)

// Args is the periodic reconcile job.
type Args struct{}

// Kind is the job kind.
func (Args) Kind() string { return "llm.reconcile" }

// Result counts what one run did.
type Result struct {
	Linked     int // moved with a request
	Unlinked   int // moved as attribution 'none' after Timeout
	Duplicates int // dropped: already stored
	Waiting    int // left for a later run
}

// Reconciler moves pending calls.
type Reconciler struct {
	ch     driver.Conn
	insert pipeline.Inserter[pipeline.LlmCallRow]
	logger *slog.Logger
	now    func() time.Time
}

// New returns a Reconciler over conn.
func New(conn driver.Conn, logger *slog.Logger) *Reconciler {
	return &Reconciler{ch: conn, insert: pipeline.ClickHouseInserters(conn).LlmCalls, logger: logger, now: time.Now}
}

// WithClock sets the clock (tests).
func (r *Reconciler) WithClock(now func() time.Time) *Reconciler {
	r.now = now
	return r
}

const pendingColumns = `project_id, app_id, environment, timestamp, trace_id, span_id, parent_span_id, response_id, provider,
	request_model, response_model, operation, pricing_tier, service_tier, input_tokens, cache_read_tokens,
	cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, audio_in_tokens, audio_out_tokens,
	image_in_tokens, units, unit_kind, provider_cost_nusd, status, error_type, finish_reason, attempt, streaming,
	usage_estimated, duration_ms, ttft_ms, agent_name, conversation_id, tool_calls, capture_layer, sdk_name, release,
	received_at`

// Run reconciles the calls pending now, a page at a time.
func (r *Reconciler) Run(ctx context.Context) (Result, error) {
	var res Result
	now := r.now().UTC()
	ready := now.Add(-Grace).UnixMilli()
	offset := 0 // pending calls that stay are skipped by later pages
	for range maxPages {
		page, err := r.readPending(ctx, ready, offset)
		if err != nil {
			return res, err
		}
		if len(page) == 0 {
			break
		}
		pr, left, err := r.reconcile(ctx, page, now)
		res.Linked += pr.Linked
		res.Unlinked += pr.Unlinked
		res.Duplicates += pr.Duplicates
		res.Waiting += pr.Waiting
		if err != nil {
			return res, err
		}
		offset += left
		if len(page) < pageRows {
			break
		}
	}
	return res, nil
}

func (r *Reconciler) readPending(ctx context.Context, readyMs int64, offset int) ([]pipeline.LlmPendingRow, error) {
	rows, err := r.ch.Query(ctx, `SELECT `+pendingColumns+` FROM api_llm_calls_pending
		WHERE received_at <= fromUnixTimestamp64Milli(?, 'UTC')
		ORDER BY received_at, project_id, trace_id, span_id LIMIT ? OFFSET ?`, readyMs, pageRows, offset)
	if err != nil {
		return nil, fmt.Errorf("read pending llm calls: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []pipeline.LlmPendingRow
	for rows.Next() {
		var (
			p                    pipeline.LlmPendingRow
			streaming, estimated uint8
		)
		if err := rows.Scan(&p.ProjectID, &p.AppID, &p.Environment, &p.Timestamp, &p.TraceID, &p.SpanID, &p.ParentSpanID,
			&p.ResponseID, &p.Provider, &p.RequestModel, &p.ResponseModel, &p.Operation, &p.PricingTier, &p.ServiceTier,
			&p.InputTokens, &p.CacheRead, &p.CacheWrite5m, &p.CacheWrite1h, &p.OutputTokens, &p.ReasoningTokens,
			&p.AudioIn, &p.AudioOut, &p.ImageIn, &p.Units, &p.UnitKind, &p.ProviderCostNUSD, &p.Status, &p.ErrorType,
			&p.FinishReason, &p.Attempt, &streaming, &estimated, &p.DurationMs, &p.TTFTMs, &p.AgentName,
			&p.ConversationID, &p.ToolCalls, &p.CaptureLayer, &p.SDKName, &p.Release, &p.ReceivedAt); err != nil {
			return nil, fmt.Errorf("scan pending llm call: %w", err)
		}
		p.Streaming, p.UsageEstimated = streaming == 1, estimated == 1
		p.Timestamp, p.ReceivedAt = p.Timestamp.UTC(), p.ReceivedAt.UTC()
		out = append(out, p)
	}
	return out, rows.Err()
}

// request is an api_requests row a call can be linked to.
type request struct {
	spanID, method, path, consumerID, consumerName, consumerGroup string
	appID                                                         uuid.UUID
	at                                                            time.Time
}

func (q request) endpoint() string { return q.method + " " + q.path }

// span is what the tree walk reads of a stored span.
type span struct{ parent, kind, agent string }

// stored is a call already in api_llm_calls, for dedupe.
type stored struct {
	traceID, spanID, responseID, requestModel, responseModel string
	at                                                       time.Time
}

// trace is one project's view of one trace.
type trace struct {
	requests []request          // by start
	bySpan   map[string]request // request span id -> request
	spans    map[string]span    // span id -> span
}

// reconcile decides every call of a page and applies the moves; left is
// how many of the page's rows stay pending.
func (r *Reconciler) reconcile(ctx context.Context, page []pipeline.LlmPendingRow, now time.Time) (res Result, left int, err error) {
	byProject := map[uuid.UUID][]pipeline.LlmPendingRow{}
	var order []uuid.UUID
	for _, p := range page {
		if _, ok := byProject[p.ProjectID]; !ok {
			order = append(order, p.ProjectID)
		}
		byProject[p.ProjectID] = append(byProject[p.ProjectID], p)
	}
	var move []pipeline.LlmCallRow
	done := map[uuid.UUID][]string{} // project -> trace_id||span_id leaving pending
	for _, project := range order {
		calls := byProject[project]
		traces, have, err := r.load(ctx, project, calls)
		if err != nil {
			return res, 0, err
		}
		// Reports with a provider response id first: of two reports of one
		// call, the one that names the response is kept.
		slices.SortStableFunc(calls, func(a, b pipeline.LlmPendingRow) int {
			if (a.ResponseID == "") != (b.ResponseID == "") {
				if a.ResponseID != "" {
					return -1
				}
				return 1
			}
			return a.Timestamp.Compare(b.Timestamp)
		})
		seen := map[string]bool{} // trace||span decided in this page (a retried export stored twice)
		for _, c := range calls {
			key := c.TraceID + c.SpanID
			if seen[key] {
				continue
			}
			seen[key] = true
			if have.contains(c) {
				res.Duplicates++
				done[project] = append(done[project], key)
				continue
			}
			t := traces[c.TraceID]
			row, linked := link(c, t)
			if !linked && now.Sub(c.ReceivedAt) < Timeout {
				res.Waiting++
				continue
			}
			if linked {
				res.Linked++
			} else {
				res.Unlinked++
			}
			move = append(move, row)
			have.add(stored{traceID: c.TraceID, spanID: c.SpanID, responseID: c.ResponseID, requestModel: c.RequestModel,
				responseModel: c.ResponseModel, at: c.Timestamp})
			done[project] = append(done[project], key)
		}
	}
	if len(move) > 0 {
		if err := r.insert(ctx, move); err != nil {
			return res, 0, fmt.Errorf("insert reconciled llm calls: %w", err)
		}
	}
	// A failed delete leaves the rows; the next run finds them stored and
	// drops them, so nothing is stored twice.
	gone := 0
	for project, keys := range done {
		if err := r.ch.Exec(ctx, `DELETE FROM api_llm_calls_pending WHERE project_id = ? AND concat(trace_id, span_id) IN ?`,
			project, keys); err != nil {
			return res, 0, fmt.Errorf("delete reconciled llm calls: %w", err)
		}
		set := map[string]bool{}
		for _, k := range keys {
			set[k] = true
		}
		for _, c := range byProject[project] {
			if set[c.TraceID+c.SpanID] {
				gone++
			}
		}
	}
	return res, len(page) - gone, nil
}

// link attributes a call to its request: the nearest request above it in
// the span tree, else the trace's request from the call's own app (the
// latest one started before the call, else the first), else the trace's
// first request, as propagated. linked is false when the trace has none.
func link(c pipeline.LlmPendingRow, t *trace) (pipeline.LlmCallRow, bool) {
	row := c.LlmCallRow
	row.Attribution = "none"
	if t == nil {
		return row, false
	}
	if row.AgentName == "" {
		row.AgentName = t.agentAbove(c.ParentSpanID)
	}
	req, ok := t.requestAbove(c.ParentSpanID)
	if !ok {
		req, ok = t.sameApp(c.AppID, c.Timestamp)
	}
	if !ok && len(t.requests) > 0 {
		req, ok = t.requests[0], true
	}
	if !ok {
		return row, false
	}
	row.Attribution = "request"
	if req.appID != c.AppID {
		row.Attribution = "propagated"
	}
	row.Method, row.Path = req.method, req.path
	row.ConsumerID, row.ConsumerName, row.ConsumerGroup = req.consumerID, req.consumerName, req.consumerGroup
	if root := t.root(req); root.spanID != req.spanID || root.at != req.at {
		row.RootEndpoint = root.endpoint()
	}
	return row, true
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

func (t *trace) sameApp(app uuid.UUID, at time.Time) (request, bool) {
	var first, latest *request
	for i := range t.requests {
		q := &t.requests[i]
		if q.appID != app {
			continue
		}
		if first == nil {
			first = q
		}
		if !q.at.After(at) {
			latest = q
		}
	}
	switch {
	case latest != nil:
		return *latest, true
	case first != nil:
		return *first, true
	}
	return request{}, false
}

// root is the topmost request above req in the span tree, else the trace's
// first request.
func (t *trace) root(req request) request {
	top, found := req, false
	if sp, ok := t.spans[req.spanID]; ok {
		t.walk(sp.parent, func(id string) bool {
			if q, ok := t.bySpan[id]; ok {
				top, found = q, true
			}
			return false
		})
	}
	if !found && len(t.requests) > 0 && t.requests[0].at.Before(req.at) {
		top = t.requests[0]
	}
	return top
}

// storedCalls indexes the calls already in api_llm_calls.
type storedCalls struct {
	keys      map[string]bool
	responses map[string]bool
	byTrace   map[string][]stored
}

func (s *storedCalls) add(c stored) {
	s.keys[c.traceID+c.spanID] = true
	if c.responseID != "" {
		s.responses[c.responseID] = true
	}
	s.byTrace[c.traceID] = append(s.byTrace[c.traceID], c)
}

// contains reports whether the call is stored already: the same span, the
// same provider response, or the same model in the same trace starting
// within SameCallWindow when the two do not name different responses.
func (s *storedCalls) contains(c pipeline.LlmPendingRow) bool {
	if s.keys[c.TraceID+c.SpanID] || (c.ResponseID != "" && s.responses[c.ResponseID]) {
		return true
	}
	for _, o := range s.byTrace[c.TraceID] {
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

// load reads, for one project's pending calls, their traces' requests and
// spans and the calls of those traces (or responses) already stored.
func (r *Reconciler) load(ctx context.Context, project uuid.UUID, calls []pipeline.LlmPendingRow) (map[string]*trace, *storedCalls, error) {
	traceIDs, responses := []string{}, []string{""} // never an empty IN list
	from, to := calls[0].Timestamp, calls[0].Timestamp
	tset := map[string]bool{}
	for _, c := range calls {
		if !tset[c.TraceID] {
			tset[c.TraceID] = true
			traceIDs = append(traceIDs, c.TraceID)
		}
		if c.ResponseID != "" {
			responses = append(responses, c.ResponseID)
		}
		from, to = minTime(from, c.Timestamp), maxTime(to, c.Timestamp)
	}
	from, to = from.Add(-traceWindow), to.Add(traceWindow)
	fromMs, toMs := from.UnixMilli(), to.UnixMilli()
	// Every row counts: a cut read would link a call to the wrong request or
	// store a duplicate, so a read past the cap fails and the run retries.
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
	rows, err := r.ch.Query(qctx, `SELECT trace_id, span_id, app_id, method, path, consumer_id, consumer_name,
		toString(consumer_group), timestamp FROM api_requests
		WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
		AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
		ORDER BY timestamp`, project, traceIDs, fromMs, toMs)
	if err != nil {
		return nil, nil, fmt.Errorf("read requests: %w", err)
	}
	for rows.Next() {
		var (
			traceID string
			q       request
		)
		if err := rows.Scan(&traceID, &q.spanID, &q.appID, &q.method, &q.path, &q.consumerID, &q.consumerName,
			&q.consumerGroup, &q.at); err != nil {
			_ = rows.Close()
			return nil, nil, fmt.Errorf("scan request: %w", err)
		}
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
	rows, err = r.ch.Query(qctx, `SELECT trace_id, span_id, parent_span_id, attributes['apilens.ai.kind'],
		attributes['apilens.ai.agent'] FROM api_spans
		WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
		AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')`, project, traceIDs, fromMs, toMs)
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
	have := &storedCalls{keys: map[string]bool{}, responses: map[string]bool{}, byTrace: map[string][]stored{}}
	rows, err = r.ch.Query(qctx, `SELECT trace_id, span_id, response_id, request_model, response_model, timestamp
		FROM api_llm_calls
		WHERE project_id = ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC') AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
		AND (trace_id IN ? OR (response_id != '' AND response_id IN ?))`, project, fromMs, toMs, traceIDs, responses)
	if err != nil {
		return nil, nil, fmt.Errorf("read stored llm calls: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var s stored
		if err := rows.Scan(&s.traceID, &s.spanID, &s.responseID, &s.requestModel, &s.responseModel, &s.at); err != nil {
			return nil, nil, fmt.Errorf("scan stored llm call: %w", err)
		}
		s.at = s.at.UTC()
		have.add(s)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, fmt.Errorf("read stored llm calls: %w", err)
	}
	for _, t := range traces {
		slices.SortStableFunc(t.requests, func(a, b request) int { return a.at.Compare(b.at) })
	}
	return traces, have, nil
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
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
	if res.Linked+res.Unlinked+res.Duplicates > 0 {
		w.logger.DebugContext(ctx, "llm calls reconciled", "linked", res.Linked, "unlinked", res.Unlinked,
			"duplicates", res.Duplicates, "waiting", res.Waiting)
	}
	return err
}
