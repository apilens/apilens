//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestTracesAndDependencies checks the trace-first reads (ADR 0012):
// GET /api/v1/traces lists a project's traces from the trace index with its
// filters and orders; GET /api/v1/dependencies answers the exact dependency
// numbers of the requests, sampled or not, whole project or one endpoint;
// GET /api/v1/dependencies/spans the stored calls behind one dependency.
// Never another project's.
func TestTracesAndDependencies(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	const slow, fast, foreign = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccccccccccccccc"
	span := func(trace, id, parent, name, kind string, offset time.Duration, ms float64) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset),
			TraceID: trace, SpanID: id, ParentSpanID: parent, Name: name, Kind: kind, ServiceName: "storefront", DurationMs: ms,
			Status: "ok", RootMethod: "GET", RootPath: "/orders/{id}", ConsumerID: "acme", Attribution: "request"}
	}
	db := func(trace, id string, offset time.Duration, ms float64, statement string) pipeline.SpanRow {
		s := span(trace, id, "root"+trace[:1], "SELECT orders", "db", offset, ms)
		s.DepKind, s.DepSystem, s.DepTarget, s.DepOperation = "db", "postgresql", "shop", "SELECT"
		s.Attributes = map[string]string{"db.statement": statement}
		return s
	}
	slowRoot := span(slow, "roota", "", "GET /orders/{id}", "server", 0, 900)
	slowRoot.StatusCode = 500
	slowRoot.Status = "error"
	pay := span(slow, "pay1", "roota", "POST api.stripe.com", "http", 300*time.Millisecond, 400)
	pay.DepKind, pay.DepSystem, pay.DepTarget, pay.DepOperation = "http", "http", "api.stripe.com", "POST"
	pay.Status = "error"
	fastRoot := span(fast, "rootb", "", "GET /orders/{id}", "server", time.Minute, 40)
	fastRoot.StatusCode, fastRoot.ConsumerID = 200, "globex"
	fastDB := db(fast, "db3", time.Minute, 5, "SELECT 3")
	fastDB.ConsumerID = "globex"
	theirSpan := db(foreign, "dbx", 0, 9999, "SELECT secret")
	theirSpan.ProjectID, theirSpan.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		slowRoot, db(slow, "db1", 10*time.Millisecond, 120, "SELECT 1"), db(slow, "db2", 150*time.Millisecond, 80, "SELECT 2"), pay,
		fastRoot, fastDB, theirSpan,
	}); err != nil {
		t.Fatal(err)
	}

	req := func(path string, ms float64, sampled bool, deps ...pipeline.Dependency) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			Method: "GET", Path: path, StatusCode: 200, ResponseTimeMs: ms, Sampled: sampled, Deps: deps}
	}
	pg := func(calls uint32, total, top float64) pipeline.Dependency {
		return pipeline.Dependency{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: calls, TotalMs: total, MaxMs: top}
	}
	stripe := pipeline.Dependency{Kind: "http", System: "http", Target: "api.stripe.com", Operation: "POST", Calls: 1, TotalMs: 400, MaxMs: 400, Errors: 1}
	theirReq := req("/orders/{id}", 5000, true, pg(100, 4000, 400))
	theirReq.ProjectID, theirReq.AppID = theirs.ProjectID, theirs.AppID
	slowReq := req("/orders/{id}", 900, true, pg(2, 200, 120), stripe)
	slowReq.TraceID, slowReq.SpanID, slowReq.ConsumerID = slow, "roota", "acme"
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		slowReq,
		req("/orders/{id}", 40, false, pg(1, 5, 5)), // sampled out: still counted
		req("/orders/{id}", 60, false),              // called nothing
		req("/health", 1, false),
		req("/reports", 300, false, pg(30, 240, 20)), // N+1
		theirReq,
	}); err != nil {
		t.Fatal(err)
	}

	type traceRow struct {
		TraceID        string   `json:"trace_id"`
		DurationMs     float64  `json:"duration_ms"`
		Spans          uint64   `json:"spans"`
		Errors         uint64   `json:"errors"`
		HasRoot        bool     `json:"has_root"`
		RootName       string   `json:"root_name"`
		RootStatusCode uint16   `json:"root_status_code"`
		Method         string   `json:"method"`
		Path           string   `json:"path"`
		ConsumerID     string   `json:"consumer_id"`
		Services       []string `json:"services"`
		DBCalls        uint64   `json:"db_calls"`
		DBMs           float64  `json:"db_ms"`
		HTTPCalls      uint64   `json:"http_calls"`
		HTTPMs         float64  `json:"http_ms"`
	}
	var traces struct {
		Total  uint64     `json:"total"`
		Traces []traceRow `json:"traces"`
	}
	list := func(query string) []traceRow {
		t.Helper()
		traces.Traces = nil
		if code := get(mine.ReadKey, "/api/v1/traces?range=1h"+query, &traces); code != http.StatusOK {
			t.Fatalf("traces%s = %d", query, code)
		}
		return traces.Traces
	}
	got := list("")
	if traces.Total != 2 || len(got) != 2 || got[0].TraceID != fast || got[1].TraceID != slow {
		t.Fatalf("traces = %d %+v, want fast then slow", traces.Total, got)
	}
	s := got[1]
	if s.Spans != 4 || s.Errors != 2 || !s.HasRoot || s.RootName != "GET /orders/{id}" || s.RootStatusCode != 500 || s.DurationMs != 900 ||
		s.Method != http.MethodGet || s.Path != "/orders/{id}" || s.ConsumerID != "acme" || len(s.Services) != 1 || s.Services[0] != "storefront" ||
		s.DBCalls != 2 || s.DBMs != 200 || s.HTTPCalls != 1 || s.HTTPMs != 400 {
		t.Errorf("slow trace = %+v", s)
	}
	for query, want := range map[string]string{
		"&sort=slowest&limit=1": slow, "&status=error": slow, "&status=ok": fast, "&consumer=globex": fast,
		"&min_duration_ms=500": slow, "&method=get&path=" + url.QueryEscape("/orders/{id}") + "&limit=1": fast,
		"&app=" + mine.AppID.String() + "&limit=1&offset=1": slow, "&env=production&limit=1": fast,
	} {
		if got := list(query); len(got) != 1 || got[0].TraceID != want {
			t.Errorf("traces%s = %+v, want %s", query, got, want)
		}
	}
	for _, query := range []string{"&env=staging", "&path=/nope", "&app=" + theirs.AppID.String()} {
		if got := list(query); len(got) != 0 || traces.Total != 0 {
			t.Errorf("traces%s = %+v, want none", query, got)
		}
	}
	if code := get(mine.ReadKey, "/api/v1/traces?app=nope", nil); code != http.StatusUnprocessableEntity {
		t.Errorf("traces with a bad app = %d, want 422", code)
	}

	// One trace names the request that made it.
	var one struct {
		Requests []struct {
			ID         string `json:"id"`
			SpanID     string `json:"span_id"`
			Path       string `json:"path"`
			ConsumerID string `json:"consumer_id"`
		} `json:"requests"`
	}
	if code := get(mine.ReadKey, "/api/v1/traces/"+slow, &one); code != http.StatusOK || len(one.Requests) != 1 ||
		one.Requests[0].ID == "" || one.Requests[0].SpanID != "roota" || one.Requests[0].Path != "/orders/{id}" || one.Requests[0].ConsumerID != "acme" {
		t.Errorf("trace requests = %d %+v, want the one slow request", code, one.Requests)
	} else if code := get(mine.ReadKey, "/api/v1/requests/"+one.Requests[0].ID, nil); code != http.StatusOK {
		t.Errorf("request by the trace's request id = %d, want 200", code)
	}

	// The trace's LLM calls come with it, whatever made them and each provider
	// response once; a trace with nothing but an LLM call is still a trace.
	const aiOnly = "dddddddddddddddddddddddddddddddd"
	llm := func(trace, span, response, attribution string, offset time.Duration) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset),
			TraceID: trace, SpanID: span, ResponseID: response, Attribution: attribution, Provider: "openai",
			RequestModel: "gpt-4o-mini", ResponseModel: "gpt-4o-mini", Operation: "chat", InputTokens: 10, OutputTokens: 5, Status: "ok", DurationMs: 50}
	}
	theirCall := llm(slow, "l9", "resp-9", "request", 0)
	theirCall.ProjectID, theirCall.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{
		llm(slow, "l1", "resp-1", "request", 100*time.Millisecond),
		llm(slow, "l1", "resp-1", "request", 100*time.Millisecond), // reported twice
		llm(slow, "l2", "resp-2", "job", 2*time.Second),
		llm(aiOnly, "l3", "resp-3", "none", 0),
		theirCall,
	}); err != nil {
		t.Fatal(err)
	}
	var withCalls struct {
		LlmCalls []struct {
			SpanID string `json:"span_id"`
		} `json:"llm_calls"`
		LlmUnavailable bool `json:"llm_unavailable"`
	}
	if code := get(mine.ReadKey, "/api/v1/traces/"+slow, &withCalls); code != http.StatusOK || withCalls.LlmUnavailable ||
		len(withCalls.LlmCalls) != 2 || withCalls.LlmCalls[0].SpanID != "l1" || withCalls.LlmCalls[1].SpanID != "l2" {
		t.Errorf("trace llm calls = %d %+v, want l1 then l2", code, withCalls)
	}
	withCalls.LlmCalls = nil
	if code := get(mine.ReadKey, "/api/v1/traces/"+aiOnly, &withCalls); code != http.StatusOK || len(withCalls.LlmCalls) != 1 {
		t.Errorf("trace with only an llm call = %d %+v, want 200 with one call", code, withCalls)
	}
	if code := get(theirs.ReadKey, "/api/v1/traces/"+aiOnly, nil); code != http.StatusNotFound {
		t.Errorf("another project's read of the trace = %d, want 404", code)
	}

	type depRow struct {
		Kind            string   `json:"kind"`
		System          string   `json:"system"`
		Target          string   `json:"target"`
		Operation       string   `json:"operation"`
		Requests        uint64   `json:"requests"`
		Calls           uint64   `json:"calls"`
		Errors          uint64   `json:"errors"`
		TotalMs         float64  `json:"total_ms"`
		AvgMs           float64  `json:"avg_ms"`
		MaxMs           float64  `json:"max_ms"`
		CallsPerRequest float64  `json:"calls_per_request"`
		RequestP95Ms    float64  `json:"request_p95_ms"`
		ShareOfMs       *float64 `json:"share_of_request_ms"`
		ShareOfRequests *float64 `json:"share_of_requests"`
	}
	type depsOut struct {
		Requests  uint64  `json:"requests"`
		RequestMs float64 `json:"request_ms"`
		Kinds     []struct {
			Kind    string  `json:"kind"`
			Calls   uint64  `json:"calls"`
			Errors  uint64  `json:"errors"`
			TotalMs float64 `json:"total_ms"`
		} `json:"kinds"`
		Dependencies []depRow `json:"dependencies"`
		More         int      `json:"more"`
	}
	var deps depsOut
	if code := get(mine.ReadKey, "/api/v1/dependencies?range=1h&method=GET&path="+url.QueryEscape("/orders/{id}"), &deps); code != http.StatusOK {
		t.Fatalf("dependencies = %d", code)
	}
	if deps.Requests != 3 || deps.RequestMs != 1000 || deps.More != 0 || len(deps.Dependencies) != 2 || len(deps.Kinds) != 2 {
		t.Fatalf("endpoint dependencies = %+v", deps)
	}
	h, d := deps.Dependencies[0], deps.Dependencies[1]
	if h.Kind != "http" || h.Target != "api.stripe.com" || h.Operation != "POST" || h.Requests != 1 || h.Calls != 1 || h.Errors != 1 ||
		h.TotalMs != 400 || h.ShareOfMs == nil || *h.ShareOfMs != 0.4 {
		t.Errorf("stripe = %+v", h)
	}
	if d.Kind != "db" || d.System != "postgresql" || d.Target != "shop" || d.Operation != "SELECT" || d.Requests != 2 || d.Calls != 3 ||
		d.TotalMs != 205 || d.MaxMs != 120 || d.AvgMs != 68.33 || d.CallsPerRequest != 1.5 || d.RequestP95Ms <= 5 ||
		d.ShareOfMs == nil || *d.ShareOfMs != 0.205 || d.ShareOfRequests == nil || *d.ShareOfRequests != 0.6667 {
		t.Errorf("postgres = %+v", d)
	}
	if k := deps.Kinds[0]; k.Kind != "http" || k.Calls != 1 || k.Errors != 1 || k.TotalMs != 400 {
		t.Errorf("kinds = %+v", deps.Kinds)
	}

	deps = depsOut{}
	if code := get(mine.ReadKey, "/api/v1/dependencies?range=1h&kind=db", &deps); code != http.StatusOK {
		t.Fatalf("project dependencies = %d", code)
	}
	// Every request of the project, one database dependency: the N+1 of /reports with it.
	if deps.Requests != 5 || deps.RequestMs != 1301 || len(deps.Dependencies) != 1 || len(deps.Kinds) != 1 ||
		deps.Dependencies[0].Calls != 33 || deps.Dependencies[0].Requests != 3 || deps.Dependencies[0].CallsPerRequest != 11 {
		t.Errorf("project dependencies = %+v", deps)
	}
	deps = depsOut{}
	if code := get(mine.ReadKey, "/api/v1/dependencies?range=1h&path=/health", &deps); code != http.StatusOK ||
		deps.Requests != 1 || len(deps.Dependencies) != 0 || deps.Dependencies == nil || deps.Kinds == nil {
		t.Errorf("dependencies of an endpoint without any = %d %+v", code, deps)
	}

	var spans struct {
		Spans []struct {
			TraceID    string            `json:"trace_id"`
			SpanID     string            `json:"span_id"`
			DurationMs float64           `json:"duration_ms"`
			Path       string            `json:"path"`
			Attributes map[string]string `json:"attributes"`
		} `json:"spans"`
	}
	base := "/api/v1/dependencies/spans?range=1h&kind=db&system=postgresql&target=shop&operation=select"
	if code := get(mine.ReadKey, base, &spans); code != http.StatusOK {
		t.Fatalf("dependency spans = %d", code)
	}
	if len(spans.Spans) != 3 || spans.Spans[0].SpanID != "db1" || spans.Spans[0].TraceID != slow || spans.Spans[0].DurationMs != 120 ||
		spans.Spans[0].Path != "/orders/{id}" || spans.Spans[0].Attributes["db.statement"] != "SELECT 1" || spans.Spans[2].SpanID != "db3" {
		t.Errorf("dependency spans = %+v", spans.Spans)
	}
	spans.Spans = nil
	if code := get(mine.ReadKey, base+"&sort=latest&limit=1", &spans); code != http.StatusOK || len(spans.Spans) != 1 || spans.Spans[0].SpanID != "db3" {
		t.Errorf("latest dependency span = %d %+v", code, spans.Spans)
	}
	spans.Spans = nil
	if code := get(mine.ReadKey, "/api/v1/dependencies/spans?range=1h&kind=http&status=error", &spans); code != http.StatusOK ||
		len(spans.Spans) != 1 || spans.Spans[0].SpanID != "pay1" {
		t.Errorf("failed http spans = %d %+v", code, spans.Spans)
	}
	spans.Spans = nil
	if code := get(mine.ReadKey, "/api/v1/dependencies/spans?range=1h&kind=db&has_target=true", &spans); code != http.StatusOK || len(spans.Spans) != 0 {
		t.Errorf("db spans without a target = %d %+v", code, spans.Spans)
	}
	if code := get(mine.ReadKey, "/api/v1/dependencies/spans?range=1h", nil); code != http.StatusUnprocessableEntity {
		t.Errorf("dependency spans without a kind = %d, want 422", code)
	}
}
