//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestTraceAttributionAndRequestDeps checks what a trace says it is (plan
// P8.5) and the dependency summary of one request (plan P8.3): the trace
// list's kind, reason, job name and kind filter, the trace read's attribution
// and its requests' summaries, the request detail's summary, and that an
// estimated summary never reaches an aggregate. A second project holds rows
// under the same trace and span ids; none of them may show.
func TestTraceAttributionAndRequestDeps(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	id := func(n int) string { return fmt.Sprintf("%032x", 0xb0+n) }
	const (
		sdk        = 1 + iota // spans stamped by the SDK, request with an exact summary
		otel                  // spans queued then linked, request with an estimate only
		job                   // a background job
		waiting               // spans still queued
		orphan                // spans settled without a request
		sampledOut            // a request sampled out: no span stored
		bare                  // a request with no summary of either kind
	)
	span := func(trace, spanID, parent, attribution, method, path string) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: trace, SpanID: spanID, ParentSpanID: parent, Name: spanID, Kind: "server", ServiceName: "storefront",
			DurationMs: 40, Status: "ok", RootMethod: method, RootPath: path, Attribution: attribution}
	}
	theirSpan := span(id(waiting), "w1", "", "", "", "")
	theirSpan.ProjectID, theirSpan.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		span(id(sdk), "s1", "", "request", "GET", "/orders/{id}"),
		span(id(otel), "o1", "", "", "", ""),
		span(id(otel), "o2", "o1", "", "", ""),
		span(id(job), "j1", "", "job", "", "sync-inventory"),
		span(id(waiting), "w1", "", "", "", ""),
		span(id(orphan), "x1", "", "", "", ""),
		span(id(bare), "b1", "", "request", "GET", "/health"),
		theirSpan,
	}); err != nil {
		t.Fatal(err)
	}
	req := func(trace, spanID, method, path string, sampled bool, deps ...pipeline.Dependency) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			Method: method, Path: path, RawPath: path, StatusCode: 200, ResponseTimeMs: 40, ConsumerID: "acme",
			TraceID: trace, SpanID: spanID, Sampled: sampled, Deps: deps}
	}
	// Their request under my otel trace id and span id, with an exact summary.
	theirReq := req(id(otel), "o1", "POST", "/checkout", true, pipeline.Dependency{Kind: "db", System: "oracle", Target: "theirs", Operation: "SELECT", Calls: 99, TotalMs: 990, MaxMs: 99})
	theirReq.ProjectID, theirReq.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		req(id(sdk), "s1", "GET", "/orders/{id}", true,
			pipeline.Dependency{Kind: "cache", System: "redis", Operation: "GET", Calls: 4, TotalMs: 2, MaxMs: 1},
			pipeline.Dependency{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: 3, TotalMs: 30, MaxMs: 20, Errors: 1}),
		req(id(otel), "o1", "POST", "/checkout", true),
		req(id(sampledOut), "z1", "GET", "/orders/{id}", false),
		req(id(bare), "b1", "GET", "/health", true),
		theirReq,
	}); err != nil {
		t.Fatal(err)
	}
	// What the attribution job would have written: the otel spans linked to
	// their request, the orphan settled as none, an estimate for the otel
	// request (an older version first, which FINAL must hide).
	settle := func(project, app any, trace, spanID, attribution, method, path string) {
		t.Helper()
		if err := conn.Exec(ctx, `INSERT INTO api_span_attribution (project_id, app_id, environment, timestamp, trace_id, span_id,
			parent_span_id, received_at, root_method, root_path, consumer_id, consumer_group, attribution, version)
			VALUES (?, ?, 'production', fromUnixTimestamp64Micro(?, 'UTC'), ?, ?, '', now64(3, 'UTC'), ?, ?, ?, '', ?, 5)`, project, app, at.UnixMicro(), trace, spanID, method, path,
			map[bool]string{true: "acme", false: ""}[attribution == "request"], attribution); err != nil {
			t.Fatal(err)
		}
	}
	settle(mine.ProjectID, mine.AppID, id(otel), "o1", "request", "POST", "/checkout")
	settle(mine.ProjectID, mine.AppID, id(otel), "o2", "request", "POST", "/checkout")
	settle(mine.ProjectID, mine.AppID, id(orphan), "x1", "none", "", "")
	// Their span of my waiting trace id is settled: mine must still read as waiting.
	settle(theirs.ProjectID, theirs.AppID, id(waiting), "w1", "none", "", "")
	estimate := func(project, app any, system string, calls uint32, version uint64) {
		t.Helper()
		if err := conn.Exec(ctx, `INSERT INTO api_request_deps_estimated (project_id, app_id, environment, timestamp, trace_id, span_id,
			method, path, dep_kinds, dep_systems, dep_targets, dep_operations, dep_calls, dep_total_ms, dep_max_ms, dep_errors,
			spans, truncated, version) VALUES (?, ?, 'production', fromUnixTimestamp64Milli(?, 'UTC'), ?, 'o1', 'POST', '/checkout', ['db','http'], [?, 'http'],
			['shop','api.stripe.com'], ['INSERT','POST'], [?, 1], [12.5, 80], [9, 80], [0, 1], ?, 1, ?)`,
			project, app, at.UnixMilli(), id(otel), system, calls, calls+1, version); err != nil {
			t.Fatal(err)
		}
	}
	estimate(mine.ProjectID, mine.AppID, "mysql", 1, 1)
	estimate(mine.ProjectID, mine.AppID, "mysql", 2, 2)
	// Their estimate for the same trace and span: must never be read as mine.
	estimate(theirs.ProjectID, theirs.AppID, "oracle", 77, 9)
	// An estimate left behind for a request that has an SDK summary must lose to it.
	if err := conn.Exec(ctx, `INSERT INTO api_request_deps_estimated (project_id, app_id, environment, timestamp, trace_id, span_id,
		dep_kinds, dep_systems, dep_targets, dep_operations, dep_calls, dep_total_ms, dep_max_ms, dep_errors, spans, truncated, version)
		VALUES (?, ?, 'production', fromUnixTimestamp64Milli(?, 'UTC'), ?, 's1', ['db'], ['mysql'], [''], ['SELECT'], [1], [1], [1], [0], 1, 0, 1)`,
		mine.ProjectID, mine.AppID, at.UnixMilli(), id(sdk)); err != nil {
		t.Fatal(err)
	}

	type dep struct {
		Kind      string  `json:"kind"`
		System    string  `json:"system"`
		Target    string  `json:"target"`
		Operation string  `json:"operation"`
		Calls     uint32  `json:"calls"`
		Errors    uint32  `json:"errors"`
		TotalMs   float64 `json:"total_ms"`
		MaxMs     float64 `json:"max_ms"`
	}
	type deps struct {
		Estimated bool   `json:"estimated"`
		Truncated bool   `json:"truncated"`
		Spans     uint32 `json:"spans"`
		Groups    []dep  `json:"groups"`
	}
	type traceRead struct {
		Attribution struct {
			Kind             string `json:"kind"`
			Reason           string `json:"reason"`
			JobName          string `json:"job_name"`
			Method           string `json:"method"`
			Path             string `json:"path"`
			ConsumerID       string `json:"consumer_id"`
			DetailSampledOut bool   `json:"detail_sampled_out"`
		} `json:"attribution"`
		Requests []struct {
			ID      string `json:"id"`
			Sampled bool   `json:"sampled"`
			Deps    *deps  `json:"deps"`
		} `json:"requests"`
	}
	read := func(t *testing.T, key string, n int) traceRead {
		t.Helper()
		var out traceRead
		if code := get(key, "/api/v1/traces/"+id(n), &out); code != http.StatusOK {
			t.Fatalf("trace %d: status %d", n, code)
		}
		return out
	}
	exact := "{false false 0 [{db postgresql shop SELECT 3 1 30 20} {cache redis  GET 4 0 2 1}]}"
	estimated := "{true true 3 [{http http api.stripe.com POST 1 1 80 80} {db mysql shop INSERT 2 0 12.5 9}]}"

	t.Run("list", func(t *testing.T) {
		type row struct {
			TraceID string `json:"trace_id"`
			Kind    string `json:"kind"`
			Reason  string `json:"reason"`
			JobName string `json:"job_name"`
			Method  string `json:"method"`
			Path    string `json:"path"`
		}
		var out struct {
			Total  uint64 `json:"total"`
			Traces []row  `json:"traces"`
		}
		list := func(query string) map[string]row {
			t.Helper()
			out.Traces = nil
			if code := get(mine.ReadKey, "/api/v1/traces?range=1h"+query, &out); code != http.StatusOK {
				t.Fatalf("traces%s: status %d", query, code)
			}
			got := map[string]row{}
			for _, r := range out.Traces {
				got[r.TraceID] = r
			}
			return got
		}
		got := list("")
		want := map[string]row{
			id(sdk):     {id(sdk), "request", "", "", "GET", "/orders/{id}"},
			id(otel):    {id(otel), "request", "", "", "POST", "/checkout"},
			id(job):     {id(job), "job", "background_job", "sync-inventory", "", ""},
			id(waiting): {id(waiting), "unattributed", "not_attributed_yet", "", "", ""},
			id(orphan):  {id(orphan), "unattributed", "no_request_found", "", "", ""},
			id(bare):    {id(bare), "request", "", "", "GET", "/health"},
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("list:\n got %v\nwant %v", got, want)
		}
		for kind, n := range map[string]int{"request": 3, "job": 1, "unattributed": 2} {
			got := list("&kind=" + kind)
			if len(got) != n || out.Total != uint64(n) {
				t.Fatalf("kind=%s: %d rows, total %d, want %d", kind, len(got), out.Total, n)
			}
			for _, r := range got {
				if r.Kind != kind {
					t.Fatalf("kind=%s answered a %s trace", kind, r.Kind)
				}
			}
		}
		if code := get(mine.ReadKey, "/api/v1/traces?range=1h&kind=nope", nil); code != http.StatusUnprocessableEntity {
			t.Fatalf("kind=nope: status %d", code)
		}
		// The other project sees its one trace, settled without a request.
		var theirsOut struct {
			Traces []row `json:"traces"`
		}
		if code := get(theirs.ReadKey, "/api/v1/traces?range=1h", &theirsOut); code != http.StatusOK || len(theirsOut.Traces) != 1 ||
			theirsOut.Traces[0].Reason != "no_request_found" {
			t.Fatalf("their list: %d %+v", code, theirsOut.Traces)
		}
	})

	t.Run("trace", func(t *testing.T) {
		for _, c := range []struct {
			n    int
			want string // kind reason job method path consumer sampledOut
		}{
			{sdk, "{request   GET /orders/{id} acme false}"},
			{otel, "{request   POST /checkout acme false}"},
			{job, "{job background_job sync-inventory    false}"},
			{waiting, "{unattributed not_attributed_yet     false}"},
			{orphan, "{unattributed no_request_found     false}"},
			{sampledOut, "{request   GET /orders/{id} acme true}"},
		} {
			if got := fmt.Sprint(read(t, mine.ReadKey, c.n).Attribution); got != c.want {
				t.Errorf("trace %d: got %s, want %s", c.n, got, c.want)
			}
		}
		// In the other project the same trace id is another trace.
		if got := fmt.Sprint(read(t, theirs.ReadKey, waiting).Attribution); got != "{unattributed no_request_found     false}" {
			t.Errorf("their waiting trace: %s", got)
		}
		if code := get(theirs.ReadKey, "/api/v1/traces/"+id(job), nil); code != http.StatusNotFound {
			t.Errorf("their read of my job trace: status %d", code)
		}
	})

	t.Run("request deps", func(t *testing.T) {
		summary := func(d *deps) string {
			if d == nil {
				return "<nil>"
			}
			return fmt.Sprint(*d)
		}
		for _, c := range []struct {
			key  string
			n    int
			want string
		}{
			{mine.ReadKey, sdk, exact},
			{mine.ReadKey, otel, estimated},
			{mine.ReadKey, sampledOut, "<nil>"},
			{mine.ReadKey, bare, "<nil>"},
			// Their request has its own exact summary, not my estimate.
			{theirs.ReadKey, otel, "{false false 0 [{db oracle theirs SELECT 99 0 990 99}]}"},
		} {
			tr := read(t, c.key, c.n)
			if len(tr.Requests) != 1 {
				t.Fatalf("trace %d: %d requests", c.n, len(tr.Requests))
			}
			if got := summary(tr.Requests[0].Deps); got != c.want {
				t.Errorf("trace %d request: got %s, want %s", c.n, got, c.want)
			}
			if tr.Requests[0].Sampled != (c.n != sampledOut) {
				t.Errorf("trace %d request: sampled %v", c.n, tr.Requests[0].Sampled)
			}
			var detail struct {
				Deps *deps `json:"deps"`
			}
			if code := get(c.key, "/api/v1/requests/"+tr.Requests[0].ID, &detail); code != http.StatusOK {
				t.Fatalf("request of trace %d: status %d", c.n, code)
			}
			if got := summary(detail.Deps); got != c.want {
				t.Errorf("request detail of trace %d: got %s, want %s", c.n, got, c.want)
			}
		}
		// My request id read with their key is not found.
		mineReq := read(t, mine.ReadKey, sdk).Requests[0].ID
		if code := get(theirs.ReadKey, "/api/v1/requests/"+mineReq, nil); code != http.StatusNotFound {
			t.Errorf("their read of my request: status %d", code)
		}
	})

	t.Run("aggregates stay exact", func(t *testing.T) {
		var raw map[string]any
		if code := get(mine.ReadKey, "/api/v1/dependencies?range=1h", &raw); code != http.StatusOK {
			t.Fatalf("dependencies: status %d", code)
		}
		body := fmt.Sprint(raw)
		if !strings.Contains(body, "postgresql") {
			t.Fatalf("dependencies: the exact summary is missing: %s", body)
		}
		for _, system := range []string{"mysql", "api.stripe.com", "oracle"} {
			if strings.Contains(body, system) {
				t.Errorf("dependencies: %s is there, from an estimate or another project: %s", system, body)
			}
		}
	})
}
