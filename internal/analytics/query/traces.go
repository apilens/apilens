package query

import (
	"context"
	"math"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"
)

// Traces and dependencies (ADR 0012): the window's traces one by one from the
// trace index, where an endpoint spends its time from the exact per-request
// dependency summaries, and the stored spans that are examples of one
// dependency.

// traceRow is one trace in the traces list, as its stored spans describe it.
type traceRow struct {
	TraceID        string    `json:"trace_id" doc:"W3C trace id, for GET /api/v1/traces/{trace_id}."`
	Start          time.Time `json:"start" doc:"Start of the first stored span."`
	DurationMs     float64   `json:"duration_ms" doc:"Duration of the root span when it was stored, else the time from the first stored span's start to the last one's end."`
	Spans          uint64    `json:"spans" doc:"Spans stored for the trace."`
	Errors         uint64    `json:"errors" doc:"Stored spans that failed."`
	HasRoot        bool      `json:"has_root" doc:"Whether the span without a parent was stored; false for a trace whose start was sampled out or happened in another system."`
	RootName       string    `json:"root_name" doc:"Name of the root span; empty when it was not stored."`
	RootStatusCode uint16    `json:"root_status_code" doc:"HTTP status code of the root span; 0 when it has none or was not stored."`
	Kind           string    `json:"kind" enum:"request,job,unattributed" doc:"What the trace is: request when its spans are attributed to an API request, job when a background job started it, unattributed when its stored spans name neither."`
	Reason         string    `json:"reason" enum:"background_job,no_request_found,not_attributed_yet," doc:"Why a trace has no request, as far as the stored data says: background_job for a job trace; no_request_found when every span that waited for attribution was settled without a request; not_attributed_yet while a span still waits for the attribution job. Empty for a request trace, and for an unattributed one nothing stored explains."`
	JobName        string    `json:"job_name" doc:"Name of the background job of a job trace; empty otherwise."`
	Method         string    `json:"method" doc:"HTTP method of the request the trace served; empty when its spans do not say, and for a job trace."`
	Path           string    `json:"path" doc:"Route template of that request; empty when its spans do not say, and for a job trace."`
	ConsumerID     string    `json:"consumer_id" doc:"The consumer that request was for; empty when none was identified."`
	Environment    string    `json:"environment" doc:"Environment of the apps that recorded the spans."`
	Services       []string  `json:"services" nullable:"false" doc:"Services that recorded the spans, sorted."`
	DBCalls        uint64    `json:"db_calls" doc:"Database calls among the stored spans."`
	DBMs           float64   `json:"db_ms" doc:"Their summed duration, in milliseconds."`
	HTTPCalls      uint64    `json:"http_calls" doc:"Outbound HTTP calls among the stored spans."`
	HTTPMs         float64   `json:"http_ms" doc:"Their summed duration, in milliseconds."`
}

type tracesInput struct {
	RangeInput
	WindowInput
	TraceFilterInput
	Sort   string `query:"sort" enum:"latest,slowest" default:"latest" doc:"Order of the list: latest first, or slowest first."`
	Limit  int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Most traces to list."`
	Offset int    `query:"offset" minimum:"0" maximum:"10000" default:"0" doc:"Traces to skip, for paging by number; not with cursor."`
	Cursor string `query:"cursor" maxLength:"512" doc:"next_cursor of the previous page, with the same filters and sort; omitted means the first page. It reaches every trace of the window, past what offset can."`
}

type tracesOutput struct {
	Body struct {
		Range      string     `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From       time.Time  `json:"from" doc:"Start of the window (inclusive)."`
		To         time.Time  `json:"to" doc:"End of the window (exclusive)."`
		Total      uint64     `json:"total" doc:"Traces matching the filters that started in the window, across all pages."`
		Traces     []traceRow `json:"traces" nullable:"false" doc:"One page of traces. They describe the spans that were stored: spans are sampled, so the exact numbers of an endpoint are in GET /api/v1/dependencies."`
		NextCursor string     `json:"next_cursor" doc:"Pass as cursor for the next page in the same order; empty on the last page."`
	}
}

// dependencyRow is one dependency of the window's requests.
type dependencyRow struct {
	Kind             string   `json:"kind" doc:"db, http, cache, queue or other."`
	System           string   `json:"system" doc:"What is called: postgresql, redis, http, ...; other for the groups a request with more than 50 folded together."`
	Target           string   `json:"target" doc:"Which one: the database name or the remote host; empty when not known."`
	Operation        string   `json:"operation" doc:"The verb: SELECT, INSERT, GET, POST, ...; empty when not known."`
	Requests         uint64   `json:"requests" doc:"Requests that called the dependency at least once."`
	Calls            uint64   `json:"calls" doc:"Calls those requests made to it."`
	Errors           uint64   `json:"errors" doc:"Calls that failed."`
	TotalMs          float64  `json:"total_ms" doc:"Summed duration of the calls, in milliseconds."`
	AvgMs            float64  `json:"avg_ms" doc:"Mean duration of one call."`
	MaxMs            float64  `json:"max_ms" doc:"The slowest call."`
	CallsPerRequest  float64  `json:"calls_per_request" doc:"Mean calls per request that called it; a high number on a database is the mark of an N+1 query."`
	RequestP50Ms     float64  `json:"request_p50_ms" doc:"Median time one request spent in the dependency (all its calls together)."`
	RequestP95Ms     float64  `json:"request_p95_ms" doc:"95th percentile of that time."`
	ShareOfRequestMs *float64 `json:"share_of_request_ms" doc:"Its summed duration over the summed response time of the window's requests (0 to 1); above 1 is possible when calls run in parallel. Null without requests."`
	ShareOfRequests  *float64 `json:"share_of_requests" doc:"The share of the window's requests that called it (0 to 1). Null without requests."`
}

// dependencyKindRow sums the dependencies of one kind.
type dependencyKindRow struct {
	Kind    string  `json:"kind" doc:"db, http, cache, queue or other."`
	Calls   uint64  `json:"calls" doc:"Calls to dependencies of the kind."`
	Errors  uint64  `json:"errors" doc:"Calls that failed."`
	TotalMs float64 `json:"total_ms" doc:"Their summed duration, in milliseconds."`
}

type dependenciesInput struct {
	RangeInput
	WindowInput
	App    string `query:"app" format:"uuid" doc:"Only requests of this app; empty means every app of the project. An app of another project matches nothing."`
	Method string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only requests with this HTTP method; matched upper case."`
	Path   string `query:"path" maxLength:"1024" doc:"Only requests to this route template; empty means every endpoint."`
	Kind   string `query:"kind" enum:"db,http,cache,queue,other," doc:"Only dependencies of this kind; empty means all."`
}

type dependenciesOutput struct {
	Body struct {
		Range        string              `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From         time.Time           `json:"from" doc:"Start of the window (inclusive)."`
		To           time.Time           `json:"to" doc:"End of the window (exclusive)."`
		Requests     uint64              `json:"requests" doc:"Requests in the window matching app, method and path, whether or not they called a dependency."`
		RequestMs    float64             `json:"request_ms" doc:"Their summed response time, in milliseconds."`
		Kinds        []dependencyKindRow `json:"kinds" nullable:"false" doc:"Totals per dependency kind, by time."`
		Dependencies []dependencyRow     `json:"dependencies" nullable:"false" doc:"The dependencies those requests called (at most 200), by summed duration. Exact: counted by the SDK on every request, sampled or not."`
		More         int                 `json:"more" doc:"Dependencies beyond the 200 listed."`
	}
}

// dependencySpanRow is one stored call to a dependency.
type dependencySpanRow struct {
	TraceID     string            `json:"trace_id" doc:"Trace of the call, for GET /api/v1/traces/{trace_id}."`
	SpanID      string            `json:"span_id" doc:"Span id of the call."`
	Name        string            `json:"name" doc:"Span name, e.g. SELECT orders or GET api.stripe.com."`
	ServiceName string            `json:"service_name" doc:"Service that made the call."`
	Start       time.Time         `json:"start" doc:"When the call started."`
	DurationMs  float64           `json:"duration_ms" doc:"Its duration, in milliseconds."`
	Status      string            `json:"status" doc:"Span status: ok, error or unset."`
	Method      string            `json:"method" doc:"HTTP method of the request that made the call; empty when not known."`
	Path        string            `json:"path" doc:"Route template of that request; empty when not known."`
	ConsumerID  string            `json:"consumer_id" doc:"The consumer that request was for; empty when none was identified."`
	Attributes  map[string]string `json:"attributes" doc:"Span attributes, as strings: the statement of a database call (db.statement), the URL of an HTTP call (http.url)."`
}

type dependencySpansInput struct {
	RangeInput
	WindowInput
	App       string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
	Method    string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only calls made while serving requests with this HTTP method; matched upper case."`
	Path      string `query:"path" maxLength:"1024" doc:"Only calls made while serving requests to this route template."`
	Kind      string `query:"kind" enum:"db,http,cache,queue,other" required:"true" doc:"Kind of the dependency."`
	System    string `query:"system" maxLength:"64" doc:"System of the dependency, as GET /api/v1/dependencies names it; empty means every system."`
	Target    string `query:"target" maxLength:"255" doc:"Its target; without has_target, empty means every target."`
	HasTarget bool   `query:"has_target" doc:"Match target exactly, so an empty target means calls without one."`
	Operation string `query:"operation" maxLength:"32" doc:"Its operation; empty means every operation."`
	Status    string `query:"status" enum:"ok,error," doc:"Only calls that succeeded (ok) or failed (error); empty means both."`
	Sort      string `query:"sort" enum:"slowest,latest" default:"slowest" doc:"Order of the list: slowest first, or latest first."`
	Limit     int    `query:"limit" minimum:"1" maximum:"100" default:"20" doc:"Most calls to list."`
}

type dependencySpansOutput struct {
	Body struct {
		Range string              `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From  time.Time           `json:"from" doc:"Start of the window (inclusive)."`
		To    time.Time           `json:"to" doc:"End of the window (exclusive)."`
		Spans []dependencySpanRow `json:"spans" nullable:"false" doc:"Stored calls to the dependency. Examples, not the count: spans are kept for sampled, failed and slow requests only."`
	}
}

// dependenciesMax bounds the dependencies list.
const dependenciesMax = 200

func registerTraces(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-traces",
		Method:      "GET",
		Path:        "/api/v1/traces",
		Summary:     "The project's traces",
		Description: "The traces that started in the window one by one (ADR 0012), latest or slowest first, narrowed by app, endpoint, consumer, " +
			"outcome, duration, or a span or dependency call they contain. A trace is described by the spans stored for it, " +
			"which are sampled. Pages with next_cursor (or offset, for the first 10,000)." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.traces)
	huma.Register(api, huma.Operation{
		OperationID: "list-dependencies",
		Method:      "GET",
		Path:        "/api/v1/dependencies",
		Summary:     "Where requests spend their time",
		Description: "The databases, HTTP services, caches and queues the window's requests called, with calls, failures and time per dependency, " +
			"for the whole project or one endpoint. The numbers are exact: SDKs count every call on the request record, which is never sampled." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencies)
	huma.Register(api, huma.Operation{
		OperationID: "list-dependency-spans",
		Method:      "GET",
		Path:        "/api/v1/dependencies/spans",
		Summary:     "Example calls to a dependency",
		Description: "Stored spans that are calls to one dependency, slowest or latest first: the statements and URLs behind a row of " +
			"GET /api/v1/dependencies, each with the trace to open." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencySpans)
}

func (s *Service) traces(ctx context.Context, in *tracesInput) (*tracesOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	folded, args, err := foldedTraces(p.ProjectID, in.Env, w, &in.TraceFilterInput, true)
	if err != nil {
		return nil, err
	}
	// Both orders end in the trace id, so traces that share a start (or a
	// duration and a start) keep one order across pages.
	order := "t_start DESC, trace_id"
	if in.Sort == "slowest" {
		order = "t_duration_us DESC, t_start DESC, trace_id"
	}
	after, afterArgs, err := traceCursorClause(in.Cursor, in.Sort, in.Offset)
	if err != nil {
		return nil, err
	}

	out := &tracesOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Traces = w.name, w.from, w.to, []traceRow{}
	var last traceCursor
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT count() FROM (`+folded+`)`, args...).Scan(&b.Total)
		return wrapErr("traces total", err)
	})
	g.Go(func() error {
		// One more than the page says whether another follows.
		pageArgs := append(append(append([]any{}, args...), afterArgs...), in.Limit+1, in.Offset)
		rows, err := s.ch.Query(gctx, `
			SELECT trace_id, t_start, t_duration, t_spans, t_errors, t_has_root, t_root_name, t_root_status, t_method, t_path,
			       t_consumer, t_env, t_services, t_db_calls, t_db_ms, t_http_calls, t_http_ms, t_duration_us, t_attribution
			FROM (`+folded+`)`+after+` ORDER BY `+order+` LIMIT ? OFFSET ?`, pageArgs...)
		if err != nil {
			return internalError("traces", err)
		}
		defer func() { _ = rows.Close() }()
		more := false
		for rows.Next() {
			var (
				r       traceRow
				hasRoot uint8
				durUs   int64
				attr    string
			)
			if err := rows.Scan(&r.TraceID, &r.Start, &r.DurationMs, &r.Spans, &r.Errors, &hasRoot, &r.RootName, &r.RootStatusCode,
				&r.Method, &r.Path, &r.ConsumerID, &r.Environment, &r.Services, &r.DBCalls, &r.DBMs, &r.HTTPCalls, &r.HTTPMs, &durUs, &attr); err != nil {
				return internalError("traces scan", err)
			}
			if len(b.Traces) == in.Limit {
				more = true
				break
			}
			last = traceCursor{sort: in.Sort, durationUs: durUs, startUs: r.Start.UnixMicro(), traceID: r.TraceID}
			r.HasRoot, r.Start = hasRoot == 1, r.Start.UTC()
			r.DurationMs, r.DBMs, r.HTTPMs = round2(r.DurationMs), round2(r.DBMs), round2(r.HTTPMs)
			if r.Services == nil {
				r.Services = []string{}
			}
			r.kindOf(attr)
			b.Traces = append(b.Traces, r)
		}
		if more {
			b.NextCursor = last.encode()
		}
		return wrapErr("traces rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	if err := s.traceReasons(qctx, p.ProjectID, w, b.Traces); err != nil {
		return nil, err
	}
	return out, nil
}

func round4(v float64) float64 { return math.Round(v*10000) / 10000 }

// depsTable is the dependency rollup of a window: the one at its request rollup's grain.
func depsTable(w window) string {
	if w.table == "api_requests_1h" {
		return "api_deps_1h"
	}
	return "api_deps_1m"
}

func (s *Service) dependencies(ctx context.Context, in *dependenciesInput) (*dependenciesOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	where += " AND bucket >= ? AND bucket < ?"
	args = append(args, w.from, w.to)
	if in.Method != "" {
		where += " AND method = ?"
		args = append(args, strings.ToUpper(in.Method))
	}
	if in.Path != "" {
		where += " AND path = ?"
		args = append(args, in.Path)
	}
	// The request totals are of every request in scope, whatever kind is asked for.
	kindWhere, kindArgs := where, append([]any{}, args...)
	if in.Kind != "" {
		kindWhere += " AND kind = ?"
		kindArgs = append(kindArgs, in.Kind)
	}
	table := depsTable(w)

	out := &dependenciesOutput{}
	b := &out.Body
	b.Range, b.From, b.To = w.name, w.from, w.to
	b.Kinds, b.Dependencies = []dependencyKindRow{}, []dependencyRow{}
	var groups uint64
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT sum(requests), sum(latency_sum_ms) FROM `+w.table+` WHERE `+where, args...).Scan(&b.Requests, &b.RequestMs)
		return wrapErr("dependencies requests", err)
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, `SELECT kind, sum(calls) AS c, sum(errors), sum(total_ms) AS ms FROM `+table+` WHERE `+kindWhere+`
			GROUP BY kind ORDER BY ms DESC, c DESC, kind`, kindArgs...)
		if err != nil {
			return internalError("dependency kinds", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var k dependencyKindRow
			if err := rows.Scan(&k.Kind, &k.Calls, &k.Errors, &k.TotalMs); err != nil {
				return internalError("dependency kinds scan", err)
			}
			k.TotalMs = round2(k.TotalMs)
			b.Kinds = append(b.Kinds, k)
		}
		return wrapErr("dependency kinds rows", rows.Err())
	})
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT uniqExact(kind, system, target, operation) FROM `+table+` WHERE `+kindWhere, kindArgs...).Scan(&groups)
		return wrapErr("dependencies count", err)
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, `
			SELECT kind, system, target, operation, sum(requests), sum(calls) AS c, sum(errors), sum(total_ms) AS ms, max(max_ms),
			       quantilesTDigestMerge(0.5, 0.95, 0.99)(request_ms)
			FROM `+table+` WHERE `+kindWhere+`
			GROUP BY kind, system, target, operation ORDER BY ms DESC, c DESC, kind, system, target, operation LIMIT ?`,
			append(append([]any{}, kindArgs...), dependenciesMax)...)
		if err != nil {
			return internalError("dependencies", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var (
				d dependencyRow
				q []float32
			)
			if err := rows.Scan(&d.Kind, &d.System, &d.Target, &d.Operation, &d.Requests, &d.Calls, &d.Errors, &d.TotalMs, &d.MaxMs, &q); err != nil {
				return internalError("dependencies scan", err)
			}
			d.RequestP50Ms, d.RequestP95Ms = quantile(q, 0), quantile(q, 1)
			b.Dependencies = append(b.Dependencies, d)
		}
		return wrapErr("dependencies rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	b.RequestMs = round2(b.RequestMs)
	b.More = max(int(groups)-len(b.Dependencies), 0)
	for i := range b.Dependencies {
		d := &b.Dependencies[i]
		if d.Calls > 0 {
			d.AvgMs = round2(d.TotalMs / float64(d.Calls))
		}
		if d.Requests > 0 {
			d.CallsPerRequest = round2(float64(d.Calls) / float64(d.Requests))
		}
		if b.Requests > 0 {
			share := round4(float64(d.Requests) / float64(b.Requests))
			d.ShareOfRequests = &share
		}
		if b.RequestMs > 0 {
			share := round4(d.TotalMs / b.RequestMs)
			d.ShareOfRequestMs = &share
		}
		d.TotalMs, d.MaxMs = round2(d.TotalMs), round2(d.MaxMs)
	}
	return out, nil
}

func (s *Service) dependencySpans(ctx context.Context, in *dependencySpansInput) (*dependencySpansOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	where += " AND timestamp >= ? AND timestamp < ? AND dep_kind = ?"
	args = append(args, w.from, w.to, in.Kind)
	for _, f := range []struct{ col, val string }{
		{"root_method", strings.ToUpper(in.Method)}, {"root_path", in.Path}, {"dep_system", in.System},
		{"dep_operation", strings.ToUpper(in.Operation)}, {"status", in.Status},
	} {
		if f.val != "" {
			where += " AND " + f.col + " = ?"
			args = append(args, f.val)
		}
	}
	if in.Target != "" || in.HasTarget {
		where += " AND dep_target = ?"
		args = append(args, in.Target)
	}
	order := "duration_ms DESC, timestamp DESC, span_id"
	if in.Sort == "latest" {
		order = "timestamp DESC, span_id"
	}
	out := &dependencySpansOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Spans = w.name, w.from, w.to, []dependencySpanRow{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT trace_id, span_id, name, service_name, timestamp, duration_ms, status, root_method, root_path, consumer_id, attributes
		FROM api_spans WHERE `+where+` ORDER BY `+order+` LIMIT ?`, append(args, in.Limit)...)
	if err != nil {
		return nil, internalError("dependency spans", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var r dependencySpanRow
		if err := rows.Scan(&r.TraceID, &r.SpanID, &r.Name, &r.ServiceName, &r.Start, &r.DurationMs, &r.Status, &r.Method, &r.Path,
			&r.ConsumerID, &r.Attributes); err != nil {
			return nil, internalError("dependency spans scan", err)
		}
		r.Start, r.Attributes = r.Start.UTC(), nonNilAttrs(r.Attributes)
		b.Spans = append(b.Spans, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("dependency spans rows", err)
	}
	return out, nil
}

// maxTraceRequests caps the requests a trace read answers. A trace has one
// request per service it passed through, so twenty is already unusual.
const maxTraceRequests = 20

// traceRequest is one API request of a trace: enough to say which endpoint
// and consumer made the trace and to open the request itself.
type traceRequest struct {
	ID             string    `json:"id" doc:"Request id, as GET /api/v1/requests/{id} takes it."`
	SpanID         string    `json:"span_id" doc:"Span id of the request's own span; empty when the SDK sent none."`
	Method         string    `json:"method" doc:"HTTP method."`
	Path           string    `json:"path" doc:"Route template."`
	StatusCode     uint16    `json:"status_code" doc:"HTTP response status."`
	Timestamp      time.Time `json:"timestamp" doc:"When the request was recorded (UTC)."`
	ResponseTimeMs float64   `json:"response_time_ms" doc:"Response time in milliseconds."`
	ConsumerID     string    `json:"consumer_id" doc:"Consumer that made the request; empty when unidentified."`
	Environment    string    `json:"environment" doc:"Environment the request ran in."`
	Sampled        bool      `json:"sampled" doc:"False when the SDK sampled the request out: its detail (spans, headers, bodies) was not kept."`
	// Deps is exact when the SDK counted it; an estimate is marked (plan P8.3).
	Deps *requestDeps `json:"deps" required:"true" doc:"The request's dependency summary, as GET /api/v1/requests/{id} answers it: exact when the SDK counted it, else the estimate built from stored spans (estimated true, a lower bound), else null."`
}

// traceRequests reads the requests of one trace of a project in the order they
// started, within bounds when some are given. The SDKs stamp a request when its
// response is done, so an inner request (a call from one service to another)
// is stamped before the request that made it; ordered by that stamp, it would
// come first and name the trace. Its start is the stamp less its response time.
func (s *Service) traceRequests(ctx context.Context, project uuid.UUID, traceID string, bounds *traceBounds) ([]traceRequest, error) {
	out := []traceRequest{}
	within, args := bounds.clause()
	args = append(append([]any{project, traceID}, args...), maxTraceRequests)
	rows, err := s.ch.Query(ctx, `
		SELECT span_id, method, path, status_code, timestamp, response_time_ms, consumer_id, environment, sampled, `+depColumns+`
		FROM api_requests WHERE project_id = ? AND trace_id = ?`+within+` ORDER BY timestamp - toIntervalMicrosecond(toInt64(response_time_ms * 1000)), timestamp LIMIT ?`, args...)
	if err != nil {
		return nil, internalError("trace requests", err)
	}
	defer func() { _ = rows.Close() }()
	// Requests without an SDK summary: the estimate, when one is stored, is
	// read for all of them at once, between the first and the last.
	var missing []int
	for rows.Next() {
		var (
			r       traceRequest
			sampled uint8
			deps    depArrays
		)
		if err := rows.Scan(append([]any{&r.SpanID, &r.Method, &r.Path, &r.StatusCode, &r.Timestamp, &r.ResponseTimeMs, &r.ConsumerID,
			&r.Environment, &sampled}, deps.dest()...)...); err != nil {
			return nil, internalError("trace requests scan", err)
		}
		r.ID = requestID{ms: r.Timestamp.UnixMilli(), traceID: traceID, spanID: r.SpanID}.encode()
		r.Sampled = sampled != 0
		if r.Deps = deps.exact(); r.Deps == nil && r.SpanID != "" {
			missing = append(missing, len(out))
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace requests rows", err)
	}
	if len(missing) > 0 {
		// Rows come in the order they started, not stamped: the stamps' range
		// is their earliest and latest.
		first, last := out[missing[0]].Timestamp, out[missing[0]].Timestamp
		for _, i := range missing[1:] {
			if t := out[i].Timestamp; t.Before(first) {
				first = t
			} else if t.After(last) {
				last = t
			}
		}
		est, err := s.estimatedDeps(ctx, project, traceID, first, last)
		if err != nil {
			return nil, err
		}
		for _, i := range missing {
			out[i].Deps = est[out[i].SpanID]
		}
	}
	return out, nil
}
