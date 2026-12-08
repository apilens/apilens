package llmreconcile

// Trace attribution (ADR 0012, plan P8): the same job that moves pending LLM
// calls also attributes the spans that arrived without a request (the
// OpenTelemetry ones) and derives a dependency summary for the requests
// whose SDK sent none.
//
//   - api_spans is a plain MergeTree, so a stored span is never rewritten.
//     A materialized view queues every span that arrived without attribution
//     in api_span_attribution (ReplacingMergeTree); the job writes a newer
//     version of the row once it knows: 'request' with the endpoint and
//     consumer of the request, or 'none'.
//   - A span is linked through the span tree: the nearest stored request of
//     the project above it (a request is found by its span id, so an
//     OpenTelemetry server span links to the request it became). A span the
//     tree does not link waits Timeout from its arrival; then a request of
//     the same app that was running when the span started is taken, when
//     every request of the trace was read, and otherwise the span is 'none'.
//   - Nothing is decided in the first Grace after a span arrived: the
//     request rows of its batch may not be stored yet.
//   - A request with no SDK summary (dep_kinds empty) whose dependency spans
//     were linked gets its summary in api_request_deps_estimated, built from
//     every dependency span stored under it and written again, with a newer
//     version, each time more of them are linked. It is always marked
//     estimated; a request with an SDK summary never gets a row.
//
// Every write is a newer version of a row, so a run that is repeated or cut
// short changes nothing: no ALTER UPDATE, no double count.

import (
	"context"
	"fmt"
	"math"
	"slices"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

const (
	// spanLockKey is the Postgres advisory lock of the span phase ("span").
	spanLockKey = int64(0x7370616e)
	// maxDepGroups and depFoldKeep bound an estimated summary the way
	// internal/ingest/deps.go bounds an SDK one.
	maxDepGroups = 50
	depFoldKeep  = maxDepGroups - 5
	depOther     = "other"

	attrRequest = "request"
	attrNone    = "none"
)

// SpanResult counts what one span phase did.
type SpanResult struct {
	Skipped   bool  // another run held the lock
	Linked    int   // spans attributed to a request
	Unlinked  int   // spans settled as 'none'
	Waiting   int   // spans left queued
	Summaries int   // estimated dependency summaries written
	Infra     error // the infrastructure failure that ended the phase
}

// pendingSpan is a queued row of api_span_attribution.
type pendingSpan struct {
	ProjectID    uuid.UUID
	AppID        uuid.UUID
	Environment  string
	Timestamp    time.Time
	TraceID      string
	SpanID       string
	ParentSpanID string
	ReceivedAt   time.Time
	version      uint64
}

// depSpan is a stored dependency span.
type depSpan struct {
	id, kind, system, target, operation string
	ms                                  float64
	failed                              bool
}

// reqMeta is what a summary needs of a request beyond the tree's view.
type reqMeta struct {
	environment string
	sdkDeps     bool // the SDK sent a summary: never estimate
}

// spanTrace is a trace with its dependency spans.
type spanTrace struct {
	trace
	deps  []depSpan
	depID map[string]bool    // dependency span ids in deps
	meta  map[string]reqMeta // request span id -> meta
}

// settled is a decided span: the new version of its row.
type settled struct {
	span        pendingSpan
	attribution string
	req         request
}

// estimate is one request's derived summary.
type estimate struct {
	traceID   string
	req       request
	meta      reqMeta
	deps      []pipeline.Dependency
	spans     uint32
	truncated bool
}

// decide attributes one queued span: settle reports whether its row is
// written now, with attribution and the request it was linked to.
func decide(p pendingSpan, t *spanTrace, now time.Time) (attribution string, req request, settle bool) {
	timedOut := !now.Before(p.ReceivedAt.Add(Timeout))
	if t == nil {
		return attrNone, request{}, timedOut
	}
	if req, ok, _ := t.requestAbove(p.SpanID); ok {
		return attrRequest, req, true
	}
	if !timedOut {
		return "", request{}, false
	}
	if !t.reqsTruncated {
		if req, ok := t.running(p.AppID, p.Timestamp); ok {
			return attrRequest, req, true
		}
	}
	return attrNone, request{}, true
}

// summarise groups the dependency spans whose nearest request above is one
// of want (request span ids) into a summary per request.
func summarise(t *spanTrace, want map[string]bool) map[string][]pipeline.Dependency {
	type key struct{ kind, system, target, operation string }
	groups := map[string]map[key]*pipeline.Dependency{}
	order := map[string][]key{}
	for _, d := range t.deps {
		req, ok, _ := t.requestAbove(d.id)
		if !ok || !want[req.spanID] {
			continue
		}
		g := groups[req.spanID]
		if g == nil {
			g = map[key]*pipeline.Dependency{}
			groups[req.spanID] = g
		}
		k := key{d.kind, d.system, d.target, d.operation}
		dep := g[k]
		if dep == nil {
			dep = &pipeline.Dependency{Kind: d.kind, System: d.system, Target: d.target, Operation: d.operation}
			g[k] = dep
			order[req.spanID] = append(order[req.spanID], k)
		}
		ms := d.ms
		if math.IsNaN(ms) || math.IsInf(ms, 0) || ms < 0 {
			ms = 0
		}
		if dep.Calls < math.MaxUint32 {
			dep.Calls++
		}
		if d.failed && dep.Errors < math.MaxUint32 {
			dep.Errors++
		}
		dep.TotalMs += ms
		dep.MaxMs = max(dep.MaxMs, ms)
	}
	out := make(map[string][]pipeline.Dependency, len(groups))
	for id, g := range groups {
		deps := make([]pipeline.Dependency, 0, len(g))
		for _, k := range order[id] {
			deps = append(deps, *g[k])
		}
		out[id] = foldDeps(deps)
	}
	return out
}

// foldDeps keeps a summary within maxDepGroups: the largest groups by time
// stay, the rest are merged per kind into an "other" group.
func foldDeps(deps []pipeline.Dependency) []pipeline.Dependency {
	sort.SliceStable(deps, func(i, j int) bool { return deps[i].TotalMs > deps[j].TotalMs })
	if len(deps) <= maxDepGroups {
		return deps
	}
	rest := map[string]int{}
	kept := deps[:depFoldKeep:depFoldKeep]
	for _, d := range deps[depFoldKeep:] {
		d.System, d.Target, d.Operation = depOther, "", ""
		i, ok := rest[d.Kind]
		if !ok {
			rest[d.Kind] = len(kept)
			kept = append(kept, d)
			continue
		}
		k := &kept[i]
		k.Calls = uint32(min(uint64(k.Calls)+uint64(d.Calls), math.MaxUint32))    // #nosec G115 -- capped
		k.Errors = uint32(min(uint64(k.Errors)+uint64(d.Errors), math.MaxUint32)) // #nosec G115 -- capped
		k.TotalMs += d.TotalMs
		k.MaxMs = max(k.MaxMs, d.MaxMs)
	}
	return kept
}

// spanRun is the state of one span phase.
type spanRun struct {
	r        *Reconciler
	ctx      context.Context
	now      time.Time
	deadline time.Time
	res      SpanResult
	pages    int
}

func (sr *spanRun) pageAllowed() bool {
	if sr.r.opts.MaxPages > 0 && sr.pages >= sr.r.opts.MaxPages {
		return false
	}
	return time.Until(sr.deadline) > 0 && sr.ctx.Err() == nil
}

func (sr *spanRun) query() (context.Context, context.CancelFunc) {
	return context.WithTimeout(sr.ctx, sr.r.opts.QueryTimeout)
}

// AttributeSpans attributes the queued spans that can be decided now and
// writes the dependency summaries they complete. It returns Skipped when
// another run holds the lock, and Infra when an infrastructure failure
// ended it; what was not reached stays queued for the next run.
func (r *Reconciler) AttributeSpans(ctx context.Context) (SpanResult, error) {
	if r.pool != nil {
		tx, err := r.pool.Begin(ctx)
		if err != nil {
			return SpanResult{}, fmt.Errorf("span attribution lock: %w", err)
		}
		defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
		var ok bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock($1)`, spanLockKey).Scan(&ok); err != nil {
			return SpanResult{}, fmt.Errorf("span attribution lock: %w", err)
		}
		if !ok {
			return SpanResult{Skipped: true}, nil
		}
	}
	budget := r.opts.SpanBudget
	if budget <= 0 {
		budget = DefaultOptions().SpanBudget
	}
	sr := &spanRun{r: r, now: r.now().UTC(), deadline: time.Now().Add(budget)}
	var cancel context.CancelFunc
	sr.ctx, cancel = context.WithDeadline(ctx, sr.deadline.Add(r.opts.PageReserve))
	defer cancel()

	projects, err := sr.projects()
	if err != nil {
		sr.res.Infra = err
	}
	r.mu.Lock()
	start := r.spanRR
	r.mu.Unlock()
	served := 0
	for i := range projects {
		if sr.res.Infra != nil || !sr.pageAllowed() {
			break
		}
		sr.serveProject(projects[(start+i)%len(projects)])
		served++
	}
	r.mu.Lock()
	if len(projects) > 0 {
		r.spanRR = (start + served) % len(projects)
	}
	r.mu.Unlock()
	r.metrics.spans.WithLabelValues("linked").Add(float64(sr.res.Linked))
	r.metrics.spans.WithLabelValues("unlinked").Add(float64(sr.res.Unlinked))
	r.metrics.summaries.Add(float64(sr.res.Summaries))
	if sr.res.Infra != nil {
		r.metrics.spanInfra.Inc()
		r.logger.WarnContext(ctx, "span attribution: infrastructure failure, phase ended; spans stay queued", "error", sr.res.Infra)
	}
	return sr.res, nil
}

// queued is the WHERE of the rows the phase may decide: still queued, young
// enough to read and past Grace.
const queued = ` attribution = '' AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
	AND received_at <= fromUnixTimestamp64Milli(?, 'UTC')`

// finalByPartition: a span's row and its newer versions share a partition
// (the day of the span), so FINAL need not merge across partitions.
const finalByPartition = ` SETTINGS do_not_merge_across_partitions_select_final = 1`

func (sr *spanRun) projects() ([]uuid.UUID, error) {
	qctx, cancel := sr.query()
	defer cancel()
	rows, err := sr.r.ch.Query(qctx, `SELECT DISTINCT project_id FROM api_span_attribution FINAL WHERE`+queued+
		` ORDER BY project_id`+finalByPartition, sr.now.Add(-ReadAge).UnixMilli(), sr.now.Add(-Grace).UnixMilli())
	if err != nil {
		return nil, fmt.Errorf("list projects with queued spans: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []uuid.UUID
	for rows.Next() {
		var p uuid.UUID
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		if len(sr.r.opts.Projects) > 0 && !slices.Contains(sr.r.opts.Projects, p) {
			continue
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (sr *spanRun) serveProject(project uuid.UUID) {
	r := sr.r
	for range r.opts.ProjectPages {
		if sr.res.Infra != nil || !sr.pageAllowed() {
			return
		}
		r.mu.Lock()
		cur := r.spanCursors[project]
		r.mu.Unlock()
		page, err := sr.readQueued(project, cur)
		if err != nil {
			sr.res.Infra = err
			return
		}
		sr.pages++
		if len(page) > 0 {
			if err := sr.process(project, page); err != nil {
				sr.res.Infra = err
				return // retry this page next run
			}
		}
		r.mu.Lock()
		if len(page) < r.opts.PageRows {
			delete(r.spanCursors, project)
		} else {
			last := page[len(page)-1]
			r.spanCursors[project] = cursor{trace: last.TraceID, span: last.SpanID}
		}
		r.mu.Unlock()
		if len(page) < r.opts.PageRows {
			return
		}
	}
}

func (sr *spanRun) readQueued(project uuid.UUID, cur cursor) ([]pendingSpan, error) {
	qctx, cancel := sr.query()
	defer cancel()
	rows, err := sr.r.ch.Query(qctx, `SELECT app_id, toString(environment), timestamp, trace_id, span_id, parent_span_id,
		received_at, version FROM api_span_attribution FINAL
		WHERE project_id = ? AND`+queued+` AND (trace_id, span_id) > (?, ?)
		ORDER BY trace_id, span_id LIMIT ?`+finalByPartition,
		project, sr.now.Add(-ReadAge).UnixMilli(), sr.now.Add(-Grace).UnixMilli(), cur.trace, cur.span, sr.r.opts.PageRows)
	if err != nil {
		return nil, fmt.Errorf("read queued spans: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []pendingSpan
	for rows.Next() {
		p := pendingSpan{ProjectID: project}
		if err := rows.Scan(&p.AppID, &p.Environment, &p.Timestamp, &p.TraceID, &p.SpanID, &p.ParentSpanID,
			&p.ReceivedAt, &p.version); err != nil {
			return nil, fmt.Errorf("scan queued span: %w", err)
		}
		p.Timestamp, p.ReceivedAt = p.Timestamp.UTC(), p.ReceivedAt.UTC()
		out = append(out, p)
	}
	return out, rows.Err()
}

// process decides one page: the summaries are written before the spans are
// settled, so a failure between the two leaves the spans queued and the
// next run writes the summaries again (a newer version of the same rows).
func (sr *spanRun) process(project uuid.UUID, page []pendingSpan) error {
	traces, err := sr.r.loadSpanTraces(sr.ctx, project, page)
	if err != nil {
		return err
	}
	var done []settled
	touched := map[string]map[string]bool{} // trace -> request span ids linked by the tree
	waiting := 0
	for _, p := range page {
		t := traces[p.TraceID]
		attribution, req, settle := decide(p, t, sr.now)
		if !settle {
			waiting++
			continue
		}
		done = append(done, settled{span: p, attribution: attribution, req: req})
		if attribution == attrRequest && req.spanID != "" {
			if touched[p.TraceID] == nil {
				touched[p.TraceID] = map[string]bool{}
			}
			touched[p.TraceID][req.spanID] = true
		}
	}
	var estimates []estimate
	for traceID, reqs := range touched {
		t := traces[traceID]
		want := map[string]bool{}
		for id := range reqs {
			if m := t.meta[id]; !m.sdkDeps {
				want[id] = true
			}
		}
		if len(want) == 0 || len(t.deps) == 0 {
			continue
		}
		for id, deps := range summarise(t, want) {
			calls := uint64(0)
			for _, d := range deps {
				calls += uint64(d.Calls)
			}
			estimates = append(estimates, estimate{traceID: traceID, req: t.bySpan[id], meta: t.meta[id], deps: deps,
				spans: uint32(min(calls, math.MaxUint32)), truncated: t.spansTruncated}) // #nosec G115 -- capped
		}
	}
	version := uint64(sr.r.now().UnixMilli()) // #nosec G115 -- a clock after 1970
	if err := sr.r.writeEstimates(sr.ctx, project, estimates, version); err != nil {
		return err
	}
	if err := sr.r.writeSettled(sr.ctx, done, version); err != nil {
		return err
	}
	sr.res.Summaries += len(estimates)
	sr.res.Waiting += waiting
	for _, s := range done {
		if s.attribution == attrRequest {
			sr.res.Linked++
		} else {
			sr.res.Unlinked++
		}
	}
	return nil
}

func (r *Reconciler) writeSettled(ctx context.Context, rows []settled, version uint64) error {
	if len(rows) == 0 {
		return nil
	}
	// One insert per day: a partition of api_span_attribution.
	byDay := map[string][]settled{}
	var days []string
	for _, s := range rows {
		d := s.span.Timestamp.Format(time.DateOnly)
		if _, ok := byDay[d]; !ok {
			days = append(days, d)
		}
		byDay[d] = append(byDay[d], s)
	}
	for _, d := range days {
		batch, err := r.ch.PrepareBatch(ctx, `INSERT INTO api_span_attribution (project_id, app_id, environment, timestamp,
			trace_id, span_id, parent_span_id, received_at, root_method, root_path, consumer_id, consumer_group,
			attribution, version)`)
		if err != nil {
			return fmt.Errorf("write span attribution: %w", err)
		}
		for _, s := range byDay[d] {
			p := s.span
			if err := batch.Append(p.ProjectID, p.AppID, p.Environment, p.Timestamp, p.TraceID, p.SpanID, p.ParentSpanID,
				p.ReceivedAt, s.req.method, s.req.path, s.req.consumerID, s.req.consumerGroup, s.attribution,
				max(version, p.version+1)); err != nil {
				_ = batch.Abort()
				return fmt.Errorf("write span attribution: %w", err)
			}
		}
		if err := batch.Send(); err != nil {
			return fmt.Errorf("write span attribution: %w", err)
		}
	}
	return nil
}

func (r *Reconciler) writeEstimates(ctx context.Context, project uuid.UUID, rows []estimate, version uint64) error {
	if len(rows) == 0 {
		return nil
	}
	byDay := map[string][]estimate{}
	var days []string
	for _, e := range rows {
		d := e.req.at.Format(time.DateOnly)
		if _, ok := byDay[d]; !ok {
			days = append(days, d)
		}
		byDay[d] = append(byDay[d], e)
	}
	for _, d := range days {
		batch, err := r.ch.PrepareBatch(ctx, `INSERT INTO api_request_deps_estimated (project_id, app_id, environment,
			timestamp, trace_id, span_id, method, path, dep_kinds, dep_systems, dep_targets, dep_operations, dep_calls,
			dep_total_ms, dep_max_ms, dep_errors, estimated, spans, truncated, version)`)
		if err != nil {
			return fmt.Errorf("write estimated dependency summaries: %w", err)
		}
		for _, e := range byDay[d] {
			n := len(e.deps)
			kinds, systems, targets, ops := make([]string, n), make([]string, n), make([]string, n), make([]string, n)
			calls, errs := make([]uint32, n), make([]uint32, n)
			total, top := make([]float64, n), make([]float64, n)
			for i, dep := range e.deps {
				kinds[i], systems[i], targets[i], ops[i] = dep.Kind, dep.System, dep.Target, dep.Operation
				calls[i], errs[i], total[i], top[i] = dep.Calls, dep.Errors, dep.TotalMs, dep.MaxMs
			}
			if err := batch.Append(project, e.req.appID, e.meta.environment, e.req.at, e.traceID, e.req.spanID,
				e.req.method, e.req.path, kinds, systems, targets, ops, calls, total, top, errs, uint8(1), e.spans,
				boolUInt8(e.truncated), version); err != nil {
				_ = batch.Abort()
				return fmt.Errorf("write estimated dependency summaries: %w", err)
			}
		}
		if err := batch.Send(); err != nil {
			return fmt.Errorf("write estimated dependency summaries: %w", err)
		}
	}
	return nil
}

// loadSpanTraces reads the requests and spans of the queued spans' traces,
// ordered and capped per trace like loadTraces, with what a summary needs.
// The queued spans themselves are part of the tree whether or not the
// capped read reached them.
func (r *Reconciler) loadSpanTraces(ctx context.Context, project uuid.UUID, page []pendingSpan) (map[string]*spanTrace, error) {
	ctx = strictCtx(ctx)
	var traceIDs []string
	traces := map[string]*spanTrace{}
	get := func(id string) *spanTrace {
		t, ok := traces[id]
		if !ok {
			t = &spanTrace{trace: trace{bySpan: map[string]request{}, spans: map[string]span{}}, meta: map[string]reqMeta{},
				depID: map[string]bool{}}
			traces[id] = t
			traceIDs = append(traceIDs, id)
		}
		return t
	}
	from, to := page[0].Timestamp, page[0].Timestamp
	for _, p := range page {
		get(p.TraceID).spans[p.SpanID] = span{parent: p.ParentSpanID}
		if p.Timestamp.Before(from) {
			from = p.Timestamp
		}
		if p.Timestamp.After(to) {
			to = p.Timestamp
		}
	}
	fromMs, toMs := from.Add(-traceWindow).UnixMilli(), to.Add(traceWindow).UnixMilli()
	for _, ids := range chunks(traceIDs, keyChunk) {
		rows, err := r.ch.Query(ctx, `SELECT trace_id, span_id, app_id, toString(environment), method, path, consumer_id,
			consumer_name, toString(consumer_group), timestamp, response_time_ms, length(dep_kinds) FROM api_requests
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
				m       reqMeta
				deps    uint64
			)
			if err := rows.Scan(&traceID, &q.spanID, &q.appID, &m.environment, &q.method, &q.path, &q.consumerID,
				&q.consumerName, &q.consumerGroup, &q.at, &q.durationMs, &deps); err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("scan request: %w", err)
			}
			q.at = q.at.UTC()
			m.sdkDeps = deps > 0
			t := get(traceID)
			t.requests = append(t.requests, q)
			if q.spanID != "" {
				t.bySpan[q.spanID] = q
				t.meta[q.spanID] = m
			}
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("read requests: %w", err)
		}
	}
	for _, ids := range chunks(traceIDs, spanChunk) {
		rows, err := r.ch.Query(ctx, `SELECT trace_id, span_id, parent_span_id, toString(dep_kind), toString(dep_system),
			dep_target, toString(dep_operation), duration_ms, status = 'error' FROM api_spans
			WHERE project_id = ? AND trace_id IN ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
			AND timestamp < fromUnixTimestamp64Milli(?, 'UTC')
			ORDER BY trace_id, timestamp, span_id LIMIT ? BY trace_id`, project, ids, fromMs, toMs, r.opts.SpansPerTrace)
		if err != nil {
			return nil, fmt.Errorf("read spans: %w", err)
		}
		counts := map[string]int{}
		for rows.Next() {
			var (
				traceID, parent string
				d               depSpan
			)
			if err := rows.Scan(&traceID, &d.id, &parent, &d.kind, &d.system, &d.target, &d.operation, &d.ms, &d.failed); err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("scan span: %w", err)
			}
			t := get(traceID)
			t.spans[d.id] = span{parent: parent}
			counts[traceID]++
			// A span stored twice (a retried batch) counts once.
			if d.kind != "" && !t.depID[d.id] {
				t.depID[d.id] = true
				t.deps = append(t.deps, d)
			}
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
