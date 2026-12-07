package query

import (
	"cmp"
	"context"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/sync/errgroup"
)

// Where the time goes, and one dependency in depth (ADR 0012, P4 and P6):
// the time of a scope's requests split into its dependencies over time, the
// endpoints that call one dependency, each app's dependency time, and each
// consumer's. The first three read the dependency rollups (api_deps_1m/1h)
// next to the request rollup; consumers have no rollup, so theirs come from
// the request rows the rollups are built from. None of it reads spans, which
// are sampled.

// DependencyFilter names one dependency, or every dependency of a kind, system
// or operation.
type DependencyFilter struct {
	Kind      string `query:"kind" enum:"db,http,cache,queue,other," doc:"Only dependencies of this kind; empty means all."`
	System    string `query:"system" maxLength:"64" doc:"System of the dependency, as GET /api/v1/dependencies names it; empty means every system."`
	Target    string `query:"target" maxLength:"255" doc:"Its target; without has_target, empty means every target."`
	HasTarget bool   `query:"has_target" doc:"Match target exactly, so an empty target means the dependency without one."`
	Operation string `query:"operation" maxLength:"32" doc:"Its operation; empty means every operation."`
}

func (f DependencyFilter) empty() bool {
	return f.Kind == "" && f.System == "" && f.Target == "" && !f.HasTarget && f.Operation == ""
}

// cond is the predicate over the four naming columns (given in that order),
// "1" when the filter is empty.
func (f DependencyFilter) cond(kind, system, target, operation string) (string, []any) {
	parts, args := []string{}, []any{}
	add := func(col, v string) {
		parts = append(parts, col+" = ?")
		args = append(args, v)
	}
	if f.Kind != "" {
		add(kind, f.Kind)
	}
	if f.System != "" {
		add(system, f.System)
	}
	if f.Target != "" || f.HasTarget {
		add(target, f.Target)
	}
	if f.Operation != "" {
		add(operation, f.Operation)
	}
	if len(parts) == 0 {
		return "1", args
	}
	return strings.Join(parts, " AND "), args
}

// DependencyScope is the scope every read here shares: the window, an
// environment, an app and an endpoint.
type DependencyScope struct {
	RangeInput
	WindowInput
	App    string `query:"app" format:"uuid" doc:"Only requests of this app; empty means every app of the project. An app of another project matches nothing."`
	Method string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only requests with this HTTP method; matched upper case."`
	Path   string `query:"path" maxLength:"1024" doc:"Only requests to this route template; empty means every endpoint."`
}

// filter is the scope's predicate without its time bounds, which differ
// between the rollups (bucket) and the request rows (timestamp).
func (in DependencyScope) filter(ctx context.Context) (string, []any, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return "", nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return "", nil, err
	}
	if in.Method != "" {
		where += " AND method = ?"
		args = append(args, strings.ToUpper(in.Method))
	}
	if in.Path != "" {
		where += " AND path = ?"
		args = append(args, in.Path)
	}
	return where, args, nil
}

// llmTable is the AI rollup at the grain of a window's request rollup.
func llmTable(w window) string {
	if w.table == "api_requests_1h" {
		return "api_llm_1h"
	}
	return "api_llm_1m"
}

// DependencyTime is where the time of a set of requests went.
type DependencyTime struct {
	Requests  uint64  `json:"requests" doc:"Requests in scope, whether or not they called a dependency."`
	RequestMs float64 `json:"request_ms" doc:"Their summed response time, in milliseconds."`
	DBMs      float64 `json:"db_ms" doc:"Summed duration of their database calls."`
	HTTPMs    float64 `json:"http_ms" doc:"Summed duration of their outbound HTTP calls."`
	CacheMs   float64 `json:"cache_ms" doc:"Summed duration of their cache calls."`
	QueueMs   float64 `json:"queue_ms" doc:"Summed duration of their queue calls."`
	OtherMs   float64 `json:"other_ms" doc:"Summed duration of their other dependency calls."`
	AIMs      float64 `json:"ai_ms" doc:"Summed duration of the AI calls attributed to them. The AI rollup does not separate the calls a request made after its response was sent, so those are in it too."`
	AppMs     float64 `json:"app_ms" doc:"What is left for the app's own code: request_ms less the dependency and AI time, never below 0 (calls that run in parallel can sum to more than the response time)."`
	Calls     uint64  `json:"calls" doc:"Calls to the dependencies kind, system, target and operation name (every dependency without them)."`
	Errors    uint64  `json:"errors" doc:"Those calls that failed."`
	TotalMs   float64 `json:"total_ms" doc:"Their summed duration, in milliseconds."`
}

// settle derives app_ms and rounds the times.
func (t *DependencyTime) settle() {
	t.AppMs = round2(math.Max(t.RequestMs-t.DBMs-t.HTTPMs-t.CacheMs-t.QueueMs-t.OtherMs-t.AIMs, 0))
	t.RequestMs, t.TotalMs, t.AIMs = round2(t.RequestMs), round2(t.TotalMs), round2(t.AIMs)
	t.DBMs, t.HTTPMs, t.CacheMs, t.QueueMs, t.OtherMs = round2(t.DBMs), round2(t.HTTPMs), round2(t.CacheMs), round2(t.QueueMs), round2(t.OtherMs)
}

type dependencyTimePoint struct {
	TS time.Time `json:"ts" doc:"Start of the bucket."`
	DependencyTime
}

type dependencyTimeseriesInput struct {
	DependencyScope
	DependencyFilter
}

type dependencyTimeseriesOutput struct {
	Body struct {
		Range         string                `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From          time.Time             `json:"from" doc:"Start of the window (inclusive, bucket-aligned)."`
		To            time.Time             `json:"to" doc:"End of the window (exclusive, bucket-aligned)."`
		BucketSeconds int                   `json:"bucket_seconds" doc:"Width of each point, in seconds."`
		Totals        DependencyTime        `json:"totals" doc:"The whole window."`
		Points        []dependencyTimePoint `json:"points" nullable:"false" doc:"One point per bucket, oldest first, zero-filled."`
	}
}

// dependencyEndpointRow is one endpoint that calls a dependency.
type dependencyEndpointRow struct {
	Method           string   `json:"method" doc:"HTTP method of the endpoint."`
	Path             string   `json:"path" doc:"Its route template."`
	Requests         uint64   `json:"requests" doc:"Requests the endpoint served in the window, whether or not they called the dependency."`
	RequestMs        float64  `json:"request_ms" doc:"Their summed response time, in milliseconds."`
	CallingRequests  uint64   `json:"calling_requests" doc:"Requests that called the dependency at least once. With a filter that spans several dependencies, a request is counted once per dependency it called."`
	Calls            uint64   `json:"calls" doc:"Calls the endpoint made to the dependency."`
	Errors           uint64   `json:"errors" doc:"Calls that failed."`
	TotalMs          float64  `json:"total_ms" doc:"Summed duration of the calls, in milliseconds."`
	AvgMs            float64  `json:"avg_ms" doc:"Mean duration of one call."`
	CallsPerRequest  float64  `json:"calls_per_request" doc:"calls / calling_requests: mean calls per request that called it."`
	ErrorRate        float64  `json:"error_rate" doc:"errors / calls (0 to 1)."`
	ShareOfRequestMs *float64 `json:"share_of_request_ms" doc:"total_ms / request_ms: the share of the endpoint's response time spent in the dependency (0 to 1; above 1 is possible when calls run in parallel). Null when the endpoint has no response time in the window."`
	ShareOfRequests  *float64 `json:"share_of_requests" doc:"calling_requests / requests. Null without requests."`
}

type dependencyEndpointsInput struct {
	DependencyScope
	DependencyFilter
	Limit int `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Most endpoints to list."`
}

type dependencyEndpointsOutput struct {
	Body struct {
		Range     string                  `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From      time.Time               `json:"from" doc:"Start of the window (inclusive)."`
		To        time.Time               `json:"to" doc:"End of the window (exclusive)."`
		Endpoints []dependencyEndpointRow `json:"endpoints" nullable:"false" doc:"The endpoints that called the dependency, by the time they spent in it."`
		More      int                     `json:"more" doc:"Endpoints beyond those listed."`
	}
}

// dependencyAppRow is where one app's request time went.
type dependencyAppRow struct {
	AppID            string   `json:"app_id" format:"uuid" doc:"The app's id."`
	Slug             string   `json:"slug" doc:"The app's slug, the name SDKs send."`
	Name             string   `json:"name" doc:"The app's display name."`
	Requests         uint64   `json:"requests" doc:"Requests the app served in the window."`
	RequestMs        float64  `json:"request_ms" doc:"Their summed response time, in milliseconds."`
	DependencyMs     float64  `json:"dependency_ms" doc:"Summed duration of the dependency calls those requests made."`
	DBMs             float64  `json:"db_ms" doc:"The database part of it."`
	HTTPMs           float64  `json:"http_ms" doc:"The outbound HTTP part of it."`
	OtherMs          float64  `json:"other_ms" doc:"The rest: cache, queue and other."`
	Calls            uint64   `json:"calls" doc:"Dependency calls those requests made."`
	Errors           uint64   `json:"errors" doc:"Calls that failed."`
	ShareOfRequestMs *float64 `json:"share_of_request_ms" doc:"dependency_ms / request_ms (0 to 1; above 1 is possible when calls run in parallel). Null when the app has no response time in the window."`
}

type dependencyAppsInput struct {
	RangeInput
	WindowInput
	Method string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only requests with this HTTP method; matched upper case."`
	Path   string `query:"path" maxLength:"1024" doc:"Only requests to this route template; empty means every endpoint."`
}

type dependencyAppsOutput struct {
	Body struct {
		Range string             `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From  time.Time          `json:"from" doc:"Start of the window (inclusive)."`
		To    time.Time          `json:"to" doc:"End of the window (exclusive)."`
		Apps  []dependencyAppRow `json:"apps" nullable:"false" doc:"The project's active apps that served requests in the window, by dependency time."`
	}
}

// dependencyConsumerRow is the dependency time of one consumer's requests.
type dependencyConsumerRow struct {
	ConsumerID        string   `json:"consumer_id" doc:"The consumer's id."`
	ConsumerName      string   `json:"consumer_name" doc:"Its latest name; empty when none was sent."`
	Requests          uint64   `json:"requests" doc:"Requests of the consumer in scope."`
	RequestMs         float64  `json:"request_ms" doc:"Their summed response time, in milliseconds."`
	SummaryRequests   uint64   `json:"summary_requests" doc:"Those that carry a dependency summary (called at least one dependency). 0 means no dependency was counted for the consumer, which is also what an SDK that does not count them sends."`
	CallingRequests   uint64   `json:"calling_requests" doc:"Requests that called a dependency the filter names at least once."`
	Calls             uint64   `json:"calls" doc:"Calls to the dependencies the filter names (every dependency without one)."`
	Errors            uint64   `json:"errors" doc:"Those calls that failed."`
	TotalMs           float64  `json:"total_ms" doc:"Their summed duration, in milliseconds."`
	DBMs              float64  `json:"db_ms" doc:"Summed duration of the consumer's database calls, whatever the filter."`
	HTTPMs            float64  `json:"http_ms" doc:"Summed duration of its outbound HTTP calls, whatever the filter."`
	DBMsPerRequest    *float64 `json:"db_ms_per_request" doc:"db_ms / summary_requests. Null when no request of the consumer carries a dependency summary."`
	HTTPMsPerRequest  *float64 `json:"http_ms_per_request" doc:"http_ms / summary_requests. Null when no request of the consumer carries a dependency summary."`
	TotalMsPerRequest *float64 `json:"total_ms_per_request" doc:"total_ms / summary_requests. Null when no request of the consumer carries a dependency summary."`
}

type dependencyConsumersInput struct {
	DependencyScope
	DependencyFilter
	Limit int `query:"limit" minimum:"1" maximum:"200" default:"100" doc:"Most consumers to list."`
}

type dependencyConsumersOutput struct {
	Body struct {
		Range     string                  `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From      time.Time               `json:"from" doc:"Start of the window (inclusive)."`
		To        time.Time               `json:"to" doc:"End of the window (exclusive)."`
		Consumers []dependencyConsumerRow `json:"consumers" nullable:"false" doc:"Identified consumers by the time their requests spent in the dependencies the filter names; with a filter, only consumers that called one."`
		More      int                     `json:"more" doc:"Consumers beyond those listed."`
	}
}

func registerDependencyDetail(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dependencies-timeseries",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/timeseries",
		Summary:     "Where the request time goes, over time",
		Description: "Per bucket and for the whole window: the requests in scope and their summed response time, the time they spent in " +
			"each kind of dependency (database, outbound HTTP, cache, queue, other) and in AI calls, and what is left for the app's own " +
			"code (app_ms = request_ms - dependency time - ai_ms, never below 0). calls, errors and total_ms are of the dependencies " +
			"kind, system, target and operation name, so one dependency can be charted. Exact: the dependency numbers are counted by " +
			"the SDK on every request, sampled or not, and read from the dependency rollup; AI time is the duration of AI calls " +
			"attributed to a request. The buckets are those of GET /api/v1/timeseries." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencyTimeseries)
	huma.Register(api, huma.Operation{
		OperationID: "list-dependency-endpoints",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/endpoints",
		Summary:     "The endpoints that call a dependency",
		Description: "For the dependencies kind, system, target and operation name: each endpoint that called them in the window, with " +
			"its calls, errors and time, calls per request, and the share of the endpoint's own response time spent there. Exact: " +
			"read from the dependency rollup, counted on every request, sampled or not." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencyEndpoints)
	huma.Register(api, huma.Operation{
		OperationID: "list-dependency-apps",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/apps",
		Summary:     "Each app's dependency time",
		Description: "Per active app of the project that served requests in the window: its requests and their summed response time, " +
			"the time they spent in dependencies (database, outbound HTTP, the rest) and that time's share of the response time. " +
			"Exact: read from the request and dependency rollups." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencyApps)
	huma.Register(api, huma.Operation{
		OperationID: "list-dependency-consumers",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/consumers",
		Summary:     "Each consumer's dependency time",
		Description: "Per identified consumer in scope: its requests, and the database and outbound HTTP time they spent, in total and " +
			"per request; with kind, system, target or operation, the calls to those dependencies and only the consumers that made " +
			"them. Exact, but not from a rollup: the dependency rollups carry no consumer, so this reads the dependency summary of " +
			"every request row in the window (never sampled), as GET /api/v1/consumers reads its requests." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencyConsumers)
}

func (s *Service) dependencyTimeseries(ctx context.Context, in *dependencyTimeseriesInput) (*dependencyTimeseriesOutput, error) {
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	// The same bars as GET /api/v1/timeseries, so the charts line up.
	w = chartWindow(w)
	where, args, err := in.filter(ctx)
	if err != nil {
		return nil, err
	}
	where += " AND bucket >= ? AND bucket < ?"
	args = append(args, w.from, w.to)
	seconds := int(w.bucket.Seconds())
	ts := fmt.Sprintf("toDateTime(toStartOfInterval(bucket, INTERVAL %d SECOND)) AS ts", seconds)

	got := map[int64]*DependencyTime{}
	at := func(t time.Time) *DependencyTime {
		k := t.Unix()
		if got[k] == nil {
			got[k] = &DependencyTime{}
		}
		return got[k]
	}
	qctx, cancel := queryCtx(ctx)
	defer cancel()

	// One after the other: the three reads fill the same buckets.
	rows, err := s.ch.Query(qctx, `SELECT `+ts+`, sum(requests), sum(latency_sum_ms) FROM `+w.table+` WHERE `+where+` GROUP BY ts`, args...)
	if err != nil {
		return nil, internalError("dependency timeseries requests", err)
	}
	for rows.Next() {
		var (
			t        time.Time
			requests uint64
			ms       float64
		)
		if err := rows.Scan(&t, &requests, &ms); err != nil {
			_ = rows.Close()
			return nil, internalError("dependency timeseries requests scan", err)
		}
		pt := at(t)
		pt.Requests, pt.RequestMs = requests, ms
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, wrapErr("dependency timeseries requests rows", err)
	}

	// The kinds are of every dependency in scope; calls, errors and total_ms of the ones asked for.
	cond, cargs := in.cond("kind", "system", "target", "operation")
	dargs := append(append(append(append([]any{}, cargs...), cargs...), cargs...), args...)
	rows, err = s.ch.Query(qctx, `
		SELECT `+ts+`, sumIf(total_ms, kind = 'db'), sumIf(total_ms, kind = 'http'), sumIf(total_ms, kind = 'cache'),
		       sumIf(total_ms, kind = 'queue'), sumIf(total_ms, kind NOT IN ('db', 'http', 'cache', 'queue')),
		       sumIf(calls, `+cond+`), sumIf(errors, `+cond+`), sumIf(total_ms, `+cond+`)
		FROM `+depsTable(w)+` WHERE `+where+` GROUP BY ts`, dargs...)
	if err != nil {
		return nil, internalError("dependency timeseries", err)
	}
	for rows.Next() {
		var (
			t time.Time
			d DependencyTime
		)
		if err := rows.Scan(&t, &d.DBMs, &d.HTTPMs, &d.CacheMs, &d.QueueMs, &d.OtherMs, &d.Calls, &d.Errors, &d.TotalMs); err != nil {
			_ = rows.Close()
			return nil, internalError("dependency timeseries scan", err)
		}
		pt := at(t)
		pt.DBMs, pt.HTTPMs, pt.CacheMs, pt.QueueMs, pt.OtherMs = d.DBMs, d.HTTPMs, d.CacheMs, d.QueueMs, d.OtherMs
		pt.Calls, pt.Errors, pt.TotalMs = d.Calls, d.Errors, d.TotalMs
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, wrapErr("dependency timeseries rows", err)
	}

	// AI calls are not dependencies (ADR 0012); their time comes from the AI rollup, for the calls
	// made while serving a request.
	rows, err = s.ch.Query(qctx, `SELECT `+ts+`, sum(duration_sum_ms) FROM `+llmTable(w)+` WHERE `+where+` AND attribution = 'request' GROUP BY ts`, args...)
	if err != nil {
		return nil, internalError("dependency timeseries ai", err)
	}
	for rows.Next() {
		var (
			t  time.Time
			ms float64
		)
		if err := rows.Scan(&t, &ms); err != nil {
			_ = rows.Close()
			return nil, internalError("dependency timeseries ai scan", err)
		}
		at(t).AIMs = ms
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, wrapErr("dependency timeseries ai rows", err)
	}

	out := &dependencyTimeseriesOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.BucketSeconds = w.name, w.from, w.to, seconds
	b.Points = make([]dependencyTimePoint, 0, int(w.to.Sub(w.from)/w.bucket))
	tot := &b.Totals
	for t := w.from; t.Before(w.to); t = t.Add(w.bucket) {
		pt := dependencyTimePoint{TS: t}
		if d := got[t.Unix()]; d != nil {
			pt.DependencyTime = *d
			tot.Requests += d.Requests
			tot.RequestMs += d.RequestMs
			tot.DBMs += d.DBMs
			tot.HTTPMs += d.HTTPMs
			tot.CacheMs += d.CacheMs
			tot.QueueMs += d.QueueMs
			tot.OtherMs += d.OtherMs
			tot.AIMs += d.AIMs
			tot.Calls += d.Calls
			tot.Errors += d.Errors
			tot.TotalMs += d.TotalMs
		}
		pt.settle()
		b.Points = append(b.Points, pt)
	}
	tot.settle()
	return out, nil
}

func (s *Service) dependencyEndpoints(ctx context.Context, in *dependencyEndpointsInput) (*dependencyEndpointsOutput, error) {
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args, err := in.filter(ctx)
	if err != nil {
		return nil, err
	}
	where += " AND bucket >= ? AND bucket < ?"
	args = append(args, w.from, w.to)
	cond, cargs := in.cond("kind", "system", "target", "operation")
	depWhere, depArgs := where+" AND "+cond, append(append([]any{}, args...), cargs...)
	limit := in.Limit
	if limit <= 0 {
		limit = 50
	}
	table := depsTable(w)

	out := &dependencyEndpointsOutput{}
	b := &out.Body
	b.Range, b.From, b.To = w.name, w.from, w.to
	b.Endpoints = []dependencyEndpointRow{}
	var groups uint64
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT uniqExact(method, path) FROM `+table+` WHERE `+depWhere, depArgs...).Scan(&groups)
		return wrapErr("dependency endpoints count", err)
	})
	g.Go(func() error {
		// The endpoints that spent most time in the dependency, each next to all its own requests.
		rows, err := s.ch.Query(gctx, `
			SELECT d.dep_method, d.dep_path, d.callers, d.dep_calls, d.dep_errors, d.dep_ms, r.reqs, r.req_ms
			FROM (
				SELECT method AS dep_method, path AS dep_path, sum(requests) AS callers, sum(calls) AS dep_calls,
				       sum(errors) AS dep_errors, sum(total_ms) AS dep_ms
				FROM `+table+` WHERE `+depWhere+`
				GROUP BY dep_method, dep_path ORDER BY dep_ms DESC, dep_calls DESC, dep_method, dep_path LIMIT ?
			) AS d
			LEFT JOIN (
				SELECT method AS req_method, path AS req_path, sum(requests) AS reqs, sum(latency_sum_ms) AS req_ms
				FROM `+w.table+` WHERE `+where+` GROUP BY req_method, req_path
			) AS r ON r.req_method = d.dep_method AND r.req_path = d.dep_path
			ORDER BY d.dep_ms DESC, d.dep_calls DESC, d.dep_method, d.dep_path`,
			append(append(append([]any{}, depArgs...), limit), args...)...)
		if err != nil {
			return internalError("dependency endpoints", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var e dependencyEndpointRow
			if err := rows.Scan(&e.Method, &e.Path, &e.CallingRequests, &e.Calls, &e.Errors, &e.TotalMs, &e.Requests, &e.RequestMs); err != nil {
				return internalError("dependency endpoints scan", err)
			}
			b.Endpoints = append(b.Endpoints, e)
		}
		return wrapErr("dependency endpoints rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	b.More = max(int(groups)-len(b.Endpoints), 0)
	for i := range b.Endpoints {
		e := &b.Endpoints[i]
		if e.Calls > 0 {
			e.AvgMs = round2(e.TotalMs / float64(e.Calls))
			e.ErrorRate = round4(float64(e.Errors) / float64(e.Calls))
		}
		if e.CallingRequests > 0 {
			e.CallsPerRequest = round2(float64(e.Calls) / float64(e.CallingRequests))
		}
		if e.Requests > 0 {
			share := round4(float64(e.CallingRequests) / float64(e.Requests))
			e.ShareOfRequests = &share
		}
		if e.RequestMs > 0 {
			share := round4(e.TotalMs / e.RequestMs)
			e.ShareOfRequestMs = &share
		}
		e.TotalMs, e.RequestMs = round2(e.TotalMs), round2(e.RequestMs)
	}
	return out, nil
}

func (s *Service) dependencyApps(ctx context.Context, in *dependencyAppsInput) (*dependencyAppsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	apps, err := s.catalog.ListProjectApps(ctx, p.ProjectID)
	if err != nil {
		return nil, internalError("app lookup", err)
	}
	where, args, err := DependencyScope{RangeInput: in.RangeInput, Method: in.Method, Path: in.Path}.filter(ctx)
	if err != nil {
		return nil, err
	}
	where += " AND bucket >= ? AND bucket < ?"
	args = append(args, w.from, w.to)

	byApp := map[string]*dependencyAppRow{}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `SELECT toString(app_id) AS app, sum(requests), sum(latency_sum_ms) FROM `+w.table+` WHERE `+where+` GROUP BY app`, args...)
	if err != nil {
		return nil, internalError("dependency apps requests", err)
	}
	for rows.Next() {
		var a dependencyAppRow
		if err := rows.Scan(&a.AppID, &a.Requests, &a.RequestMs); err != nil {
			_ = rows.Close()
			return nil, internalError("dependency apps requests scan", err)
		}
		byApp[a.AppID] = &a
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, wrapErr("dependency apps requests rows", err)
	}
	rows, err = s.ch.Query(qctx, `
		SELECT toString(app_id) AS app, sum(total_ms), sumIf(total_ms, kind = 'db'), sumIf(total_ms, kind = 'http'), sum(calls), sum(errors)
		FROM `+depsTable(w)+` WHERE `+where+` GROUP BY app`, args...)
	if err != nil {
		return nil, internalError("dependency apps", err)
	}
	for rows.Next() {
		var (
			d  dependencyAppRow
			id string
		)
		if err := rows.Scan(&id, &d.DependencyMs, &d.DBMs, &d.HTTPMs, &d.Calls, &d.Errors); err != nil {
			_ = rows.Close()
			return nil, internalError("dependency apps scan", err)
		}
		if a := byApp[id]; a != nil {
			a.DependencyMs, a.DBMs, a.HTTPMs, a.Calls, a.Errors = d.DependencyMs, d.DBMs, d.HTTPMs, d.Calls, d.Errors
		}
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, wrapErr("dependency apps rows", err)
	}

	out := &dependencyAppsOutput{}
	b := &out.Body
	b.Range, b.From, b.To = w.name, w.from, w.to
	b.Apps = []dependencyAppRow{}
	// The catalog's order (by slug) breaks ties.
	for _, app := range apps {
		a := byApp[app.ID.String()]
		if a == nil || a.Requests == 0 {
			continue
		}
		a.Slug, a.Name = app.Slug, app.Name
		a.OtherMs = round2(math.Max(a.DependencyMs-a.DBMs-a.HTTPMs, 0))
		if a.RequestMs > 0 {
			share := round4(a.DependencyMs / a.RequestMs)
			a.ShareOfRequestMs = &share
		}
		a.RequestMs, a.DependencyMs, a.DBMs, a.HTTPMs = round2(a.RequestMs), round2(a.DependencyMs), round2(a.DBMs), round2(a.HTTPMs)
		b.Apps = append(b.Apps, *a)
	}
	slices.SortStableFunc(b.Apps, func(x, y dependencyAppRow) int { return cmp.Compare(y.DependencyMs, x.DependencyMs) })
	return out, nil
}

func (s *Service) dependencyConsumers(ctx context.Context, in *dependencyConsumersInput) (*dependencyConsumersOutput, error) {
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args, err := in.filter(ctx)
	if err != nil {
		return nil, err
	}
	// The bounds and the identified-consumer rule of GET /api/v1/consumers.
	where += " AND timestamp >= ? AND timestamp < ? AND consumer_id != ''"
	args = append(args, w.from, w.to)
	limit := in.Limit
	if limit <= 0 {
		limit = 100
	}
	// pick sums one array of the summary over the dependencies the filter names.
	cond, cargs := in.cond("k", "s", "t", "o")
	pick := func(col string) string {
		return "arraySum(arrayFilter((v, k, s, t, o) -> " + cond + ", " + col + ", dep_kinds, dep_systems, dep_targets, dep_operations))"
	}
	having := ""
	if !in.empty() {
		having = " HAVING dep_callers > 0"
	}
	inner := `
		SELECT consumer_id, argMax(consumer_name, timestamp) AS name, count() AS reqs, sum(response_time_ms) AS req_ms,
		       countIf(notEmpty(dep_kinds)) AS summaries,
		       countIf(` + pick("dep_calls") + ` > 0) AS dep_callers,
		       sum(` + pick("dep_calls") + `) AS dep_n, sum(` + pick("dep_errors") + `) AS dep_err, sum(` + pick("dep_total_ms") + `) AS dep_ms,
		       sum(arraySum(arrayFilter((v, k) -> k = 'db', dep_total_ms, dep_kinds))) AS db_ms,
		       sum(arraySum(arrayFilter((v, k) -> k = 'http', dep_total_ms, dep_kinds))) AS http_ms
		FROM api_requests WHERE ` + where + `
		GROUP BY consumer_id` + having
	// The filter's values once per pick, in the order the picks appear.
	iargs := []any{}
	for range 4 {
		iargs = append(iargs, cargs...)
	}
	iargs = append(iargs, args...)

	out := &dependencyConsumersOutput{}
	b := &out.Body
	b.Range, b.From, b.To = w.name, w.from, w.to
	b.Consumers = []dependencyConsumerRow{}
	var groups uint64
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT count() FROM (`+inner+`)`, iargs...).Scan(&groups)
		return wrapErr("dependency consumers count", err)
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, inner+` ORDER BY dep_ms DESC, reqs DESC, consumer_id LIMIT ?`, append(append([]any{}, iargs...), limit)...)
		if err != nil {
			return internalError("dependency consumers", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var c dependencyConsumerRow
			if err := rows.Scan(&c.ConsumerID, &c.ConsumerName, &c.Requests, &c.RequestMs, &c.SummaryRequests, &c.CallingRequests,
				&c.Calls, &c.Errors, &c.TotalMs, &c.DBMs, &c.HTTPMs); err != nil {
				return internalError("dependency consumers scan", err)
			}
			b.Consumers = append(b.Consumers, c)
		}
		return wrapErr("dependency consumers rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	b.More = max(int(groups)-len(b.Consumers), 0)
	for i := range b.Consumers {
		c := &b.Consumers[i]
		if c.SummaryRequests > 0 {
			// Over the requests that carry a summary, as on the Consumers
			// page: a request from an SDK without one says nothing about time.
			n := float64(c.SummaryRequests)
			dbMs, httpMs, totalMs := round2(c.DBMs/n), round2(c.HTTPMs/n), round2(c.TotalMs/n)
			c.DBMsPerRequest, c.HTTPMsPerRequest, c.TotalMsPerRequest = &dbMs, &httpMs, &totalMs
		}
		c.RequestMs, c.TotalMs, c.DBMs, c.HTTPMs = round2(c.RequestMs), round2(c.TotalMs), round2(c.DBMs), round2(c.HTTPMs)
	}
	return out, nil
}
