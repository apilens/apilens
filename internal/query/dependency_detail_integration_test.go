//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestDependencyDetail checks the reads behind "where the time goes" and one
// dependency in depth (ADR 0012, P4 and P6): the time of a scope's requests
// split by dependency kind, AI and app code over time; the endpoints that
// call one dependency; each app's and each consumer's dependency time. All
// exact (sampled-out requests count), and never another project's.
func TestDependencyDetail(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	req := func(path, consumer string, ms float64, deps ...pipeline.Dependency) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			Method: "GET", Path: path, StatusCode: 200, ResponseTimeMs: ms, ConsumerID: consumer, Deps: deps}
	}
	pg := func(calls uint32, total, top float64) pipeline.Dependency {
		return pipeline.Dependency{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: calls, TotalMs: total, MaxMs: top}
	}
	stripe := pipeline.Dependency{Kind: "http", System: "http", Target: "api.stripe.com", Operation: "POST", Calls: 1, TotalMs: 400, MaxMs: 400, Errors: 1}
	theirReq := req("/orders/{id}", "acme", 5000, pg(100, 4000, 400))
	theirReq.ProjectID, theirReq.AppID = theirs.ProjectID, theirs.AppID
	// An app the catalog does not know (deleted): in the project's totals, not in the apps list.
	gone := req("/gone", "", 10, pg(1, 4, 4))
	gone.AppID = uuid.New()
	sampled := req("/orders/{id}", "acme", 900, pg(2, 200, 120), stripe)
	sampled.Sampled = true
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		sampled,
		req("/orders/{id}", "globex", 40, pg(1, 5, 5)), // sampled out: still counted
		req("/orders/{id}", "globex", 60),              // called nothing
		req("/health", "", 1),
		req("/reports", "acme", 300, pg(30, 240, 20)),
		req("/ping", "quiet", 2), // a consumer without any dependency summary
		gone,
		theirReq,
	}); err != nil {
		t.Fatal(err)
	}
	llm := func(span, attribution string, ms float64) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: "trace-ai", SpanID: span, ResponseID: "msg_" + span, Attribution: attribution, Method: "GET", Path: "/orders/{id}",
			Provider: "anthropic", RequestModel: "claude-sonnet-4-5", Operation: "chat", Status: "ok", Attempt: 1, DurationMs: ms}
	}
	job := llm("b", "job", 999)
	job.Method, job.Path, job.JobName = "", "", "nightly"
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{llm("a", "request", 100), job}); err != nil {
		t.Fatal(err)
	}

	type timeRow struct {
		TS        time.Time `json:"ts"`
		Requests  uint64    `json:"requests"`
		RequestMs float64   `json:"request_ms"`
		DBMs      float64   `json:"db_ms"`
		HTTPMs    float64   `json:"http_ms"`
		CacheMs   float64   `json:"cache_ms"`
		QueueMs   float64   `json:"queue_ms"`
		OtherMs   float64   `json:"other_ms"`
		AIMs      float64   `json:"ai_ms"`
		AppMs     float64   `json:"app_ms"`
		Calls     uint64    `json:"calls"`
		Errors    uint64    `json:"errors"`
		TotalMs   float64   `json:"total_ms"`
	}
	type series struct {
		BucketSeconds int       `json:"bucket_seconds"`
		Totals        timeRow   `json:"totals"`
		Points        []timeRow `json:"points"`
	}
	timeseries := func(key, query string) series {
		t.Helper()
		var out series
		if code := get(key, "/api/v1/dependencies/timeseries?"+query, &out); code != http.StatusOK {
			t.Fatalf("timeseries?%s = %d", query, code)
		}
		return out
	}

	// The project: 7 requests, 1311 ms; 449 ms database, 400 ms HTTP, 100 ms AI (the job's call is not a request's), the rest app code.
	all := timeseries(mine.ReadKey, "range=1h")
	want := timeRow{Requests: 7, RequestMs: 1313, DBMs: 449, HTTPMs: 400, AIMs: 100, AppMs: 364, Calls: 35, Errors: 1, TotalMs: 849}
	if got := all.Totals; got != want {
		t.Fatalf("totals = %+v, want %+v", got, want)
	}
	if all.BucketSeconds != 60 || len(all.Points) != 60 {
		t.Fatalf("points = %d of %ds, want 60 of 60s", len(all.Points), all.BucketSeconds)
	}
	filled := 0
	for _, p := range all.Points {
		if p.Requests == 0 {
			if (p != timeRow{TS: p.TS}) {
				t.Fatalf("empty bucket = %+v", p)
			}
			continue
		}
		filled++
		p.TS = time.Time{}
		if p != want {
			t.Fatalf("bucket = %+v, want %+v", p, want)
		}
	}
	if filled != 1 {
		t.Fatalf("%d buckets with requests, want 1", filled)
	}
	// The hour rollup answers the same totals.
	if got := timeseries(mine.ReadKey, "range=7d").Totals; got != want {
		t.Fatalf("7d totals = %+v, want %+v", got, want)
	}

	// One endpoint and one dependency: the breakdown stays the endpoint's, calls/errors/total_ms are the dependency's.
	orders := "method=get&path=" + url.QueryEscape("/orders/{id}")
	stripeQ := "&kind=http&system=http&target=api.stripe.com&has_target=true&operation=POST"
	one := timeseries(mine.ReadKey, "range=1h&"+orders+stripeQ).Totals
	if want := (timeRow{Requests: 3, RequestMs: 1000, DBMs: 205, HTTPMs: 400, AIMs: 100, AppMs: 295, Calls: 1, Errors: 1, TotalMs: 400}); one != want {
		t.Fatalf("orders x stripe = %+v, want %+v", one, want)
	}
	// Parallel calls can sum past the response time: app code stops at 0.
	if got := timeseries(mine.ReadKey, "range=1h&path=/health").Totals; got.Requests != 1 || got.AppMs != 1 || got.TotalMs != 0 {
		t.Fatalf("health = %+v", got)
	}
	// Never another project's numbers, in either direction.
	if got := timeseries(theirs.ReadKey, "range=1h").Totals; got.Requests != 1 || got.RequestMs != 5000 || got.DBMs != 4000 || got.HTTPMs != 0 || got.AIMs != 0 || got.Calls != 100 {
		t.Fatalf("their totals = %+v", got)
	}
	if got := timeseries(theirs.ReadKey, "range=1h&app="+mine.AppID.String()).Totals; got != (timeRow{}) {
		t.Fatalf("their read of my app = %+v, want nothing", got)
	}
	if code := get(mine.ReadKey, "/api/v1/dependencies/timeseries?app=nope", nil); code != http.StatusUnprocessableEntity {
		t.Fatalf("bad app = %d, want 422", code)
	}

	type endpointRow struct {
		Method           string   `json:"method"`
		Path             string   `json:"path"`
		Requests         uint64   `json:"requests"`
		RequestMs        float64  `json:"request_ms"`
		CallingRequests  uint64   `json:"calling_requests"`
		Calls            uint64   `json:"calls"`
		Errors           uint64   `json:"errors"`
		TotalMs          float64  `json:"total_ms"`
		AvgMs            float64  `json:"avg_ms"`
		CallsPerRequest  float64  `json:"calls_per_request"`
		ErrorRate        float64  `json:"error_rate"`
		ShareOfRequestMs *float64 `json:"share_of_request_ms"`
		ShareOfRequests  *float64 `json:"share_of_requests"`
	}
	var eps struct {
		Endpoints []endpointRow `json:"endpoints"`
		More      int           `json:"more"`
	}
	endpoints := func(key, query string) []endpointRow {
		t.Helper()
		eps.Endpoints, eps.More = nil, 0
		if code := get(key, "/api/v1/dependencies/endpoints?"+query, &eps); code != http.StatusOK {
			t.Fatalf("endpoints?%s = %d", query, code)
		}
		return eps.Endpoints
	}
	pgQ := "&kind=db&system=postgresql&target=shop&has_target=true&operation=SELECT"
	got := endpoints(mine.ReadKey, "range=1h"+pgQ)
	if len(got) != 3 || eps.More != 0 || got[0].Path != "/reports" || got[1].Path != "/orders/{id}" || got[2].Path != "/gone" {
		t.Fatalf("postgres endpoints = %+v", got)
	}
	if e := got[0]; e.Requests != 1 || e.CallingRequests != 1 || e.Calls != 30 || e.TotalMs != 240 || e.AvgMs != 8 || e.CallsPerRequest != 30 ||
		e.ShareOfRequestMs == nil || *e.ShareOfRequestMs != 0.8 || e.ShareOfRequests == nil || *e.ShareOfRequests != 1 {
		t.Fatalf("/reports = %+v", e)
	}
	// /orders/{id}: 3 requests of 1000 ms; two called postgres, three times, for 205 ms.
	if e := got[1]; e.Method != http.MethodGet || e.Requests != 3 || e.RequestMs != 1000 || e.CallingRequests != 2 || e.Calls != 3 || e.TotalMs != 205 ||
		e.CallsPerRequest != 1.5 || e.Errors != 0 || e.ErrorRate != 0 || *e.ShareOfRequestMs != 0.205 || *e.ShareOfRequests != 0.6667 {
		t.Fatalf("/orders/{id} = %+v", e)
	}
	if got := endpoints(mine.ReadKey, "range=1h&limit=1"+pgQ); len(got) != 1 || eps.More != 2 || got[0].Path != "/reports" {
		t.Fatalf("limit 1 = %+v, more %d", got, eps.More)
	}
	if got := endpoints(mine.ReadKey, "range=7d"+stripeQ); len(got) != 1 || got[0].Path != "/orders/{id}" || got[0].Errors != 1 || got[0].ErrorRate != 1 ||
		got[0].Calls != 1 || *got[0].ShareOfRequestMs != 0.4 {
		t.Fatalf("stripe endpoints = %+v", got)
	}
	if got := endpoints(theirs.ReadKey, "range=1h"+pgQ); len(got) != 1 || got[0].Calls != 100 || got[0].Requests != 1 {
		t.Fatalf("their endpoints = %+v", got)
	}
	if got := endpoints(theirs.ReadKey, "range=1h"+stripeQ); len(got) != 0 {
		t.Fatalf("their stripe endpoints = %+v, want none", got)
	}

	type appRow struct {
		AppID            string   `json:"app_id"`
		Slug             string   `json:"slug"`
		Requests         uint64   `json:"requests"`
		RequestMs        float64  `json:"request_ms"`
		DependencyMs     float64  `json:"dependency_ms"`
		DBMs             float64  `json:"db_ms"`
		HTTPMs           float64  `json:"http_ms"`
		OtherMs          float64  `json:"other_ms"`
		Calls            uint64   `json:"calls"`
		Errors           uint64   `json:"errors"`
		ShareOfRequestMs *float64 `json:"share_of_request_ms"`
	}
	var apps struct {
		Apps []appRow `json:"apps"`
	}
	if code := get(mine.ReadKey, "/api/v1/dependencies/apps?range=1h", &apps); code != http.StatusOK {
		t.Fatalf("apps = %d", code)
	}
	// The catalog's one app; the deleted app's request is not listed and not in its numbers.
	if len(apps.Apps) != 1 {
		t.Fatalf("apps = %+v, want one", apps.Apps)
	}
	if a := apps.Apps[0]; a.AppID != mine.AppID.String() || a.Slug != "storefront" || a.Requests != 6 || a.RequestMs != 1303 || a.DependencyMs != 845 ||
		a.DBMs != 445 || a.HTTPMs != 400 || a.OtherMs != 0 || a.Calls != 34 || a.Errors != 1 || a.ShareOfRequestMs == nil || *a.ShareOfRequestMs != 0.6485 {
		t.Fatalf("app = %+v", a)
	}
	apps.Apps = nil
	if code := get(theirs.ReadKey, "/api/v1/dependencies/apps?range=1h", &apps); code != http.StatusOK || len(apps.Apps) != 1 ||
		apps.Apps[0].AppID != theirs.AppID.String() || apps.Apps[0].DependencyMs != 4000 {
		t.Fatalf("their apps = %d %+v", code, apps.Apps)
	}

	type consumerRow struct {
		ConsumerID        string   `json:"consumer_id"`
		Requests          uint64   `json:"requests"`
		RequestMs         float64  `json:"request_ms"`
		SummaryRequests   uint64   `json:"summary_requests"`
		CallingRequests   uint64   `json:"calling_requests"`
		Calls             uint64   `json:"calls"`
		Errors            uint64   `json:"errors"`
		TotalMs           float64  `json:"total_ms"`
		DBMs              float64  `json:"db_ms"`
		HTTPMs            float64  `json:"http_ms"`
		DBMsPerRequest    *float64 `json:"db_ms_per_request"`
		HTTPMsPerRequest  *float64 `json:"http_ms_per_request"`
		TotalMsPerRequest *float64 `json:"total_ms_per_request"`
	}
	var cons struct {
		Consumers []consumerRow `json:"consumers"`
		More      int           `json:"more"`
	}
	consumers := func(key, query string) []consumerRow {
		t.Helper()
		cons.Consumers, cons.More = nil, 0
		if code := get(key, "/api/v1/dependencies/consumers?"+query, &cons); code != http.StatusOK {
			t.Fatalf("consumers?%s = %d", query, code)
		}
		return cons.Consumers
	}
	// Identified consumers only (the /health and /gone requests have none), by dependency time.
	cs := consumers(mine.ReadKey, "range=1h")
	if len(cs) != 3 || cons.More != 0 || cs[0].ConsumerID != "acme" || cs[1].ConsumerID != "globex" || cs[2].ConsumerID != "quiet" {
		t.Fatalf("consumers = %+v", cs)
	}
	if c := cs[0]; c.Requests != 2 || c.RequestMs != 1200 || c.SummaryRequests != 2 || c.CallingRequests != 2 || c.Calls != 33 || c.Errors != 1 ||
		c.TotalMs != 840 || c.DBMs != 440 || c.HTTPMs != 400 || *c.DBMsPerRequest != 220 || *c.HTTPMsPerRequest != 200 || *c.TotalMsPerRequest != 420 {
		t.Fatalf("acme = %+v", c)
	}
	// globex: the sampled-out request's call counts; its other request called nothing.
	if c := cs[1]; c.Requests != 2 || c.SummaryRequests != 1 || c.CallingRequests != 1 || c.Calls != 1 || c.DBMs != 5 || *c.DBMsPerRequest != 2.5 || *c.HTTPMsPerRequest != 0 {
		t.Fatalf("globex = %+v", c)
	}
	// No summary on any request: unknown, not 0 per request.
	if c := cs[2]; c.Requests != 1 || c.SummaryRequests != 0 || c.DBMsPerRequest != nil || c.HTTPMsPerRequest != nil || c.TotalMsPerRequest != nil {
		t.Fatalf("quiet = %+v", c)
	}
	// One dependency: only the consumers that called it, with its numbers; db_ms and http_ms stay the consumer's.
	if cs := consumers(mine.ReadKey, "range=1h"+stripeQ); len(cs) != 1 || cs[0].ConsumerID != "acme" || cs[0].Calls != 1 || cs[0].Errors != 1 ||
		cs[0].TotalMs != 400 || cs[0].CallingRequests != 1 || cs[0].DBMs != 440 || *cs[0].TotalMsPerRequest != 200 {
		t.Fatalf("stripe consumers = %+v", cs)
	}
	if cs := consumers(mine.ReadKey, "range=1h&limit=1&"+orders+pgQ); len(cs) != 1 || cons.More != 1 || cs[0].ConsumerID != "acme" || cs[0].Calls != 2 || cs[0].TotalMs != 200 {
		t.Fatalf("orders x postgres consumers = %+v, more %d", cs, cons.More)
	}
	if cs := consumers(theirs.ReadKey, "range=1h"); len(cs) != 1 || cs[0].ConsumerID != "acme" || cs[0].Requests != 1 || cs[0].DBMs != 4000 {
		t.Fatalf("their consumers = %+v", cs)
	}

	for _, path := range []string{"timeseries", "endpoints", "apps", "consumers"} {
		if code := get(mine.APIKey, "/api/v1/dependencies/"+path, nil); code != http.StatusForbidden {
			t.Fatalf("%s with an ingest key = %d, want 403", path, code)
		}
	}
}
