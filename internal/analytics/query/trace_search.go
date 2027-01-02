package query

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

// Finding traces (ADR 0012): the filters the trace list and its duration
// histogram share, the list's keyset cursor, and the search over stored spans.
// Everything here reads what was stored: spans are sampled, so none of these
// numbers is a count of the traffic.

// TraceFilterInput narrows the traces of a window. It is exported because Huma
// reads the query parameters of an embedded struct only when it is.
type TraceFilterInput struct {
	App           string   `query:"app" format:"uuid" doc:"Only traces with a span of this app; empty means every app of the project. An app of another project matches nothing."`
	Method        string   `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only traces of requests with this HTTP method; matched upper case."`
	Path          string   `query:"path" maxLength:"1024" doc:"Only traces of requests to this route template."`
	Consumer      string   `query:"consumer" maxLength:"256" doc:"Only traces of requests for this consumer id."`
	Status        string   `query:"status" enum:"ok,error," doc:"Only traces without a failed span (ok) or with one (error); empty means both."`
	MinDurationMs float64  `query:"min_duration_ms" minimum:"0" doc:"Only traces at least this long, in milliseconds."`
	MaxDurationMs float64  `query:"max_duration_ms" minimum:"0" doc:"Only traces shorter than this, in milliseconds; 0 means no upper bound. With min_duration_ms it selects one bucket of GET /api/v1/traces/histogram."`
	SpanKind      string   `query:"span_kind" maxLength:"32" doc:"Only traces with a stored span of exactly this kind, as the SDK reported it (server, client, internal, producer, consumer, db, http, ...); empty means any."`
	DepKind       string   `query:"dep_kind" enum:"db,http,cache,queue,other," doc:"Only traces with a stored call to a dependency of this kind; empty means any."`
	DepSystem     string   `query:"dep_system" maxLength:"64" doc:"Only traces with a stored call to this system (postgresql, redis, http, ...), as GET /api/v1/dependencies names it."`
	DepTarget     string   `query:"dep_target" maxLength:"255" doc:"Only traces with a stored call to this target: the database name or the remote host."`
	Kind          string   `query:"kind" enum:"request,job,unattributed," doc:"Only traces of this kind: request (attributed to an API request), job (started by a background job) or unattributed (neither); empty means all."`
	SpanName      string   `query:"span_name" maxLength:"256" doc:"Only traces with a stored span whose name contains this text, any letter case."`
	SpanService   string   `query:"span_service" maxLength:"256" doc:"Only traces with a stored span this service recorded."`
	Attr          []string `query:"attr,explode" maxItems:"10" doc:"Repeatable key:op:value conditions on a span's attributes (op eq, neq, contains or exists): only traces with one stored span that meets all of them, together with span_kind, dep_* , span_name and span_service."`
}

// containsSpan reports whether the filter asks for a span the trace must
// contain. span_kind, dep_kind, dep_system and dep_target together describe
// one span: a trace matches when a single stored span satisfies all of them.
func (f *TraceFilterInput) containsSpan() bool {
	return f.SpanKind != "" || f.DepKind != "" || f.DepSystem != "" || f.DepTarget != "" || strings.TrimSpace(f.SpanName) != "" || f.SpanService != "" || len(f.Attr) > 0
}

// foldedTraces is the subquery that folds the hourly rows of the trace index
// into one row per trace that started in w and matches f, with its arguments.
// Filters on a trace as a whole are applied after the fold; what a trace must
// contain is a set of trace ids read from the spans (the index keeps no list
// of kinds or dependencies), over the same hours the fold reads.
// withDuration false leaves the duration bounds out, for the histogram that
// draws every bucket around the selected one.
func foldedTraces(project uuid.UUID, env string, w window, f *TraceFilterInput, withDuration bool) (string, []any, error) {
	// A trace is listed in the window it started in; the read begins an hour
	// early because the bucket holding from may begin before it.
	lo, hi := w.from.Add(-time.Hour), w.to
	where, args := "project_id = ? AND bucket >= ? AND bucket < ?", []any{project, lo, hi}
	if f.containsSpan() {
		// The hour test selects exactly the spans the fold reads; the plain
		// bounds beside it are what the timestamp index can prune by.
		sub := "project_id = ? AND timestamp >= ? AND timestamp < ? AND toStartOfHour(timestamp) >= ? AND toStartOfHour(timestamp) < ?"
		args = append(args, project, lo, hi.Add(time.Hour), lo, hi)
		for _, c := range []struct{ col, val string }{
			{"kind", f.SpanKind}, {"dep_kind", f.DepKind}, {"dep_system", f.DepSystem}, {"dep_target", f.DepTarget}, {"service_name", f.SpanService},
		} {
			if c.val != "" {
				sub += " AND " + c.col + " = ?"
				args = append(args, c.val)
			}
		}
		if n := strings.TrimSpace(f.SpanName); n != "" {
			sub += " AND positionCaseInsensitiveUTF8(name, ?) > 0"
			args = append(args, n)
		}
		conds, err := parseSpanAttrs(f.Attr)
		if err != nil {
			return "", nil, err
		}
		attrSQL, attrArgs := spanAttrSQL(conds)
		sub += attrSQL
		args = append(args, attrArgs...)
		where += " AND trace_id IN (SELECT trace_id FROM api_spans WHERE " + sub + ")"
	}

	having := "t_start >= ? AND t_start < ?"
	args = append(args, w.from, w.to)
	if env != "" {
		having += " AND t_env = ?"
		args = append(args, env)
	}
	if f.App != "" {
		id, err := uuid.Parse(f.App)
		if err != nil {
			return "", nil, huma.Error422UnprocessableEntity("app must be a UUID")
		}
		having += " AND has(t_apps, toUUID(?))"
		args = append(args, id.String())
	}
	for _, c := range []struct{ col, val string }{
		{"t_method", strings.ToUpper(f.Method)}, {"t_path", f.Path}, {"t_consumer", f.Consumer},
	} {
		if c.val != "" {
			having += " AND " + c.col + " = ?"
			args = append(args, c.val)
		}
	}
	switch f.Kind {
	case traceKindRequest, traceKindJob:
		having += " AND t_attribution = ?"
		args = append(args, f.Kind)
	case traceKindUnattributed:
		having += " AND t_attribution = ''"
	}
	switch f.Status {
	case "ok":
		having += " AND t_errors = 0"
	case "error":
		having += " AND t_errors > 0"
	}
	if withDuration {
		if f.MaxDurationMs > 0 && f.MaxDurationMs <= f.MinDurationMs {
			return "", nil, huma.Error422UnprocessableEntity("max_duration_ms must be above min_duration_ms")
		}
		if f.MinDurationMs > 0 {
			having += " AND t_duration >= ?"
			args = append(args, f.MinDurationMs)
		}
		if f.MaxDurationMs > 0 {
			having += " AND t_duration < ?"
			args = append(args, f.MaxDurationMs)
		}
	}
	// The aliases never reuse a column name: one that did would shadow the
	// column inside the other aggregates. t_duration_us and t_start_us are the
	// integers the list orders and pages by, so a cursor compares exactly.
	return `
		SELECT trace_id,
		       min(started_at) AS t_start, max(ended_at) AS t_end, sum(spans) AS t_spans, sum(errors) AS t_errors,
		       max(has_root) AS t_has_root, max(root_name) AS t_root_name, max(root_status_code) AS t_root_status,
		       max(root_method) AS t_method, max(root_path) AS t_path, max(consumer_id) AS t_consumer,
		       max(environment) AS t_env, max(attribution) AS t_attribution, groupUniqArrayArray(app_ids) AS t_apps,
		       arraySort(groupUniqArrayArray(services)) AS t_services,
		       sum(db_calls) AS t_db_calls, sum(db_ms) AS t_db_ms, sum(http_calls) AS t_http_calls, sum(http_ms) AS t_http_ms,
		       if(t_has_root = 1, max(root_duration_ms), dateDiff('microsecond', t_start, t_end) / 1000) AS t_duration,
		       toInt64(round(greatest(least(t_duration, 1e12), 0) * 1000)) AS t_duration_us,
		       toUnixTimestamp64Micro(t_start) AS t_start_us
		FROM api_traces WHERE ` + where + `
		GROUP BY trace_id HAVING ` + having, args, nil
}

// traceCursor is the last trace of a page: the sort keys of the list, in
// microseconds, and the trace id that breaks their ties.
type traceCursor struct {
	sort       string
	durationUs int64
	startUs    int64
	traceID    string
}

func (c traceCursor) encode() string {
	return base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, "%s:%d:%d:%s", c.sort, c.durationUs, c.startUs, c.traceID))
}

var errTraceCursor = "invalid cursor; pass next_cursor of the previous page"

// traceCursorClause is the WHERE that continues the list after cursor, for a
// list in the given sort. A cursor belongs to one sort and replaces offset.
func traceCursorClause(cursor, sort string, offset int) (string, []any, error) {
	if cursor == "" {
		return "", nil, nil
	}
	if offset > 0 {
		return "", nil, huma.Error422UnprocessableEntity("pass cursor or offset, not both")
	}
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", nil, huma.Error422UnprocessableEntity(errTraceCursor)
	}
	parts := strings.SplitN(string(raw), ":", 4)
	if len(parts) != 4 || parts[3] == "" {
		return "", nil, huma.Error422UnprocessableEntity(errTraceCursor)
	}
	dur, err1 := strconv.ParseInt(parts[1], 10, 64)
	start, err2 := strconv.ParseInt(parts[2], 10, 64)
	if err1 != nil || err2 != nil {
		return "", nil, huma.Error422UnprocessableEntity(errTraceCursor)
	}
	if parts[0] != sort {
		return "", nil, huma.Error422UnprocessableEntity("cursor belongs to another sort; start again from the first page")
	}
	id := parts[3]
	after := "(t_start_us < ? OR (t_start_us = ? AND trace_id > ?))"
	args := []any{start, start, id}
	if sort == "slowest" {
		after = "(t_duration_us < ? OR (t_duration_us = ? AND " + after + "))"
		args = append([]any{dur, dur}, args...)
	}
	return " WHERE " + after, args, nil
}

// traceHistogramBounds are the lower bounds of the duration buckets, in
// milliseconds: 1-2-5 steps, so each bucket is about as wide as the one before
// it on a log scale. The last bucket has no upper bound.
var traceHistogramBounds = []float64{0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000}

type traceHistogramBucket struct {
	MinMs  float64  `json:"min_ms" doc:"Shortest duration of the bucket (inclusive), in milliseconds; min_duration_ms of GET /api/v1/traces."`
	MaxMs  *float64 `json:"max_ms" doc:"Its upper bound (exclusive), max_duration_ms of GET /api/v1/traces; null for the last bucket, which has none."`
	Traces uint64   `json:"traces" doc:"Stored traces that long."`
}

type traceHistogramInput struct {
	RangeInput
	WindowInput
	TraceFilterInput
}

type traceHistogramOutput struct {
	Body struct {
		Range   string                 `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From    time.Time              `json:"from" doc:"Start of the window (inclusive)."`
		To      time.Time              `json:"to" doc:"End of the window (exclusive)."`
		Total   uint64                 `json:"total" doc:"Stored traces counted: those matching every filter but the duration bounds."`
		Buckets []traceHistogramBucket `json:"buckets" nullable:"false" doc:"Every duration bucket in order, empty ones included. Stored traces only: spans are sampled, and slow and failed requests are kept more often, so this is the shape of what can be opened, not the latency distribution of the traffic."`
	}
}

func (s *Service) traceHistogram(ctx context.Context, in *traceHistogramInput) (*traceHistogramOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	// The duration bounds are left out so the chosen bucket is drawn among the
	// others, not alone.
	folded, args, err := foldedTraces(p.ProjectID, in.Env, w, &in.TraceFilterInput, false)
	if err != nil {
		return nil, err
	}
	// The bucket of a trace is the last bound at or below its duration; the
	// bounds are constants of this file, never input.
	bucketOf := "multiIf("
	for i := 1; i < len(traceHistogramBounds); i++ {
		bucketOf += "t_duration < " + strconv.FormatFloat(traceHistogramBounds[i], 'f', -1, 64) + ", " + strconv.Itoa(i-1) + ", "
	}
	bucketOf += strconv.Itoa(len(traceHistogramBounds)-1) + ")"

	out := &traceHistogramOutput{}
	b := &out.Body
	b.Range, b.From, b.To = w.name, w.from, w.to
	b.Buckets = make([]traceHistogramBucket, len(traceHistogramBounds))
	for i, lo := range traceHistogramBounds {
		b.Buckets[i].MinMs = lo
		if i+1 < len(traceHistogramBounds) {
			hi := traceHistogramBounds[i+1]
			b.Buckets[i].MaxMs = &hi
		}
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `SELECT toInt32(`+bucketOf+`) AS b, count() FROM (`+folded+`) GROUP BY b`, args...)
	if err != nil {
		return nil, internalError("trace histogram", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			i int32
			n uint64
		)
		if err := rows.Scan(&i, &n); err != nil {
			return nil, internalError("trace histogram scan", err)
		}
		if i >= 0 && int(i) < len(b.Buckets) {
			b.Buckets[i].Traces = n
			b.Total += n
		}
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace histogram rows", err)
	}
	return out, nil
}

// spanSearchRow is one trace with stored spans matching a span search.
type spanSearchRow struct {
	TraceID      string    `json:"trace_id" doc:"Trace the spans belong to, for GET /api/v1/traces/{trace_id}."`
	Matches      uint64    `json:"matches" doc:"Stored spans of the trace that match, within the window."`
	Errors       uint64    `json:"errors" doc:"Of those, the ones that failed."`
	First        time.Time `json:"first" doc:"Start of the earliest matching span."`
	TotalMs      float64   `json:"total_ms" doc:"Summed duration of the matching spans, in milliseconds."`
	Method       string    `json:"method" doc:"HTTP method of the request the trace served; empty when its spans do not say."`
	Path         string    `json:"path" doc:"Route template of that request; empty when its spans do not say."`
	SpanID       string    `json:"span_id" doc:"Span id of the slowest matching span."`
	Name         string    `json:"name" doc:"Its name, e.g. SELECT orders or GET api.stripe.com."`
	Kind         string    `json:"kind" doc:"Its span kind, as the SDK reported it: server, client, internal, db, http, ..."`
	ServiceName  string    `json:"service_name" doc:"Service that recorded it."`
	DurationMs   float64   `json:"duration_ms" doc:"Its duration, in milliseconds."`
	Status       string    `json:"status" doc:"Its status: ok, error or unset."`
	DepKind      string    `json:"dep_kind" doc:"Kind of the dependency it called: db, http, cache, queue or other; empty when it is not a dependency call."`
	DepSystem    string    `json:"dep_system" doc:"System of that dependency; empty when it is not a dependency call."`
	DepTarget    string    `json:"dep_target" doc:"Its target; empty when not known."`
	DepOperation string    `json:"dep_operation" doc:"Its operation; empty when not known."`
}

type spanSearchInput struct {
	RangeInput
	WindowInput
	App           string  `query:"app" format:"uuid" doc:"Only spans of this app; empty means every app of the project. An app of another project matches nothing."`
	Name          string  `query:"name" maxLength:"256" doc:"Only spans whose name contains this text, in any letter case."`
	SpanKind      string  `query:"span_kind" maxLength:"32" doc:"Only spans of exactly this kind, as the SDK reported it (server, client, internal, producer, consumer, db, http, ...); empty means any."`
	DepKind       string  `query:"dep_kind" enum:"db,http,cache,queue,other," doc:"Only calls to a dependency of this kind; empty means any."`
	DepSystem     string  `query:"dep_system" maxLength:"64" doc:"Only calls to this system, as GET /api/v1/dependencies names it."`
	DepTarget     string  `query:"dep_target" maxLength:"255" doc:"Only calls to this target: the database name or the remote host."`
	DepOperation  string  `query:"dep_operation" maxLength:"32" doc:"Only calls with this operation: SELECT, GET, ..."`
	Status        string  `query:"status" enum:"ok,error," doc:"Only spans that did not fail (ok) or failed (error); empty means both."`
	MinDurationMs float64 `query:"min_duration_ms" minimum:"0" doc:"Only spans at least this long, in milliseconds."`
	Sort          string  `query:"sort" enum:"slowest,latest" default:"slowest" doc:"Order of the traces: by their slowest matching span, or by their latest one."`
	Limit         int     `query:"limit" minimum:"1" maximum:"100" default:"50" doc:"Most traces to list."`
}

type spanSearchOutput struct {
	Body struct {
		Range    string          `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From     time.Time       `json:"from" doc:"Start of the window (inclusive)."`
		To       time.Time       `json:"to" doc:"End of the window (exclusive)."`
		Searched string          `json:"searched" enum:"stored_spans" doc:"What was searched: stored_spans. Spans are kept for sampled, failed and slow requests only, so a trace missing here may still have happened; the exact numbers of a dependency are in GET /api/v1/dependencies."`
		Traces   []spanSearchRow `json:"traces" nullable:"false" doc:"Traces with a matching stored span that started in the window, each with its slowest match."`
		More     bool            `json:"more" doc:"Whether more traces match than the limit lists; narrow the search or the window to reach them."`
	}
}

func (s *Service) spanSearch(ctx context.Context, in *spanSearchInput) (*spanSearchOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	name := strings.TrimSpace(in.Name)
	if name == "" && in.SpanKind == "" && in.DepKind == "" && in.DepSystem == "" && in.DepTarget == "" && in.DepOperation == "" {
		return nil, huma.Error422UnprocessableEntity("pass what to search for: name, span_kind, dep_kind, dep_system, dep_target or dep_operation")
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	// The window bounds the read: the spans table is partitioned by day and
	// indexed on the timestamp, and the search has no other index to use.
	where += " AND timestamp >= ? AND timestamp < ?"
	args = append(args, w.from, w.to)
	if name != "" {
		where += " AND name ILIKE ?"
		args = append(args, likeContains(name))
	}
	for _, c := range []struct{ col, val string }{
		{"kind", in.SpanKind}, {"dep_kind", in.DepKind}, {"dep_system", in.DepSystem}, {"dep_target", in.DepTarget},
		{"dep_operation", in.DepOperation},
	} {
		if c.val != "" {
			where += " AND " + c.col + " = ?"
			args = append(args, c.val)
		}
	}
	switch in.Status {
	case "ok":
		where += " AND status != 'error'"
	case "error":
		where += " AND status = 'error'"
	}
	if in.MinDurationMs > 0 {
		where += " AND duration_ms >= ?"
		args = append(args, in.MinDurationMs)
	}
	order := "s_duration DESC, trace_id"
	if in.Sort == "latest" {
		order = "s_last DESC, trace_id"
	}

	out := &spanSearchOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Searched, b.Traces = w.name, w.from, w.to, "stored_spans", []spanSearchRow{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	// The slowest match of a trace is picked by (duration, span id), so two
	// spans of one duration always give the same one.
	rows, err := s.ch.Query(qctx, `
		SELECT trace_id, count() AS s_matches, countIf(status = 'error') AS s_errors, min(timestamp) AS s_first,
		       max(timestamp) AS s_last, sum(duration_ms) AS s_total, max(root_method) AS s_method, max(root_path) AS s_path,
		       argMax(span_id, (duration_ms, span_id)) AS s_span, argMax(name, (duration_ms, span_id)) AS s_name,
		       argMax(kind, (duration_ms, span_id)) AS s_kind, argMax(service_name, (duration_ms, span_id)) AS s_service,
		       max(duration_ms) AS s_duration, argMax(status, (duration_ms, span_id)) AS s_status,
		       argMax(dep_kind, (duration_ms, span_id)) AS s_dep_kind, argMax(dep_system, (duration_ms, span_id)) AS s_dep_system,
		       argMax(dep_target, (duration_ms, span_id)) AS s_dep_target, argMax(dep_operation, (duration_ms, span_id)) AS s_dep_operation
		FROM api_spans WHERE `+where+`
		GROUP BY trace_id ORDER BY `+order+` LIMIT ?`, append(args, in.Limit+1)...)
	if err != nil {
		return nil, internalError("span search", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			r    spanSearchRow
			last time.Time
		)
		if err := rows.Scan(&r.TraceID, &r.Matches, &r.Errors, &r.First, &last, &r.TotalMs, &r.Method, &r.Path, &r.SpanID, &r.Name,
			&r.Kind, &r.ServiceName, &r.DurationMs, &r.Status, &r.DepKind, &r.DepSystem, &r.DepTarget, &r.DepOperation); err != nil {
			return nil, internalError("span search scan", err)
		}
		if len(b.Traces) == in.Limit {
			b.More = true
			break
		}
		r.First, r.TotalMs, r.DurationMs = r.First.UTC(), round2(r.TotalMs), round2(r.DurationMs)
		b.Traces = append(b.Traces, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("span search rows", err)
	}
	return out, nil
}

func registerTraceSearch(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-trace-histogram",
		Method:      http.MethodGet,
		Path:        "/api/v1/traces/histogram",
		Summary:     "Durations of the stored traces",
		Description: "The traces GET /api/v1/traces lists for the same filters, counted per duration bucket (1-2-5 steps from under a " +
			"millisecond to over a minute). The duration bounds of the filter are not applied, so a chosen bucket is drawn among the " +
			"others. Stored traces only: spans are sampled, so this is not the latency distribution of the traffic." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.traceHistogram)
	huma.Register(api, huma.Operation{
		OperationID: "search-trace-spans",
		Method:      http.MethodGet,
		Path:        "/api/v1/traces/spans",
		Summary:     "Traces by a span they contain",
		Description: "Finds traces by a span stored in the window: its name, its kind, or the dependency it calls. One row per trace, " +
			"with its slowest matching span, at most 100 traces. Only stored spans are searched: spans are kept for sampled, failed " +
			"and slow requests, so a trace that is not found may still have happened." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.spanSearch)
}
