//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestAICallsAndModels checks GET /api/v1/ai/calls (latest first, each filter,
// paging), /api/v1/ai/calls/{id} (the call and the request that made it) and
// /api/v1/ai/models (spend, latency and endpoints per model), never another
// project's calls.
func TestAICallsAndModels(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	now := time.Now().UTC()
	// Real calls start at any millisecond; whole seconds would hide a lookup that drops them.
	at := now.Truncate(time.Hour).Add(time.Minute + 123*time.Millisecond)
	if d := now.Sub(at); d < 10*time.Second || d > 50*time.Minute {
		at = now.Add(-5 * time.Minute).Truncate(time.Second).Add(123 * time.Millisecond)
	}
	call := func(i int, consumer, method, path, provider, model string, in, out uint64) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Second),
			TraceID: "trace-sum", SpanID: "span-" + string(rune('a'+i)), ResponseID: "msg_" + string(rune('a'+i)),
			Attribution: "request", Method: method, Path: path, ConsumerID: consumer, ConsumerName: "Acme", Provider: provider, RequestModel: model,
			Operation: "chat", InputTokens: in, OutputTokens: out, Status: "ok", Attempt: 1, DurationMs: 300}
	}
	failed := call(2, "globex", "POST", "/chat", "openai", "gpt-4o-mini", 10, 5)
	failed.Status, failed.ErrorType, failed.TraceID = "error", "rate_limit_error", "trace-chat"
	estimated := call(3, "acme", "POST", "/summarize", "anthropic", "claude-sonnet-4-5", 0, 100_000)
	estimated.UsageEstimated = true
	job := call(4, "", "", "", "anthropic", "claude-sonnet-4-5", 1000, 0)
	job.Attribution, job.JobName, job.TraceID = "job", "nightly", ""
	other := call(5, "acme", "POST", "/summarize", "openai", "gpt-4o", 1000, 0)
	other.ProjectID, other.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{
		call(1, "acme", "POST", "/summarize", "anthropic", "claude-sonnet-4-5", 1_000_000, 0), // $3
		failed, estimated, job, other,
	}); err != nil {
		t.Fatal(err)
	}
	// The request whose serving made the /summarize calls.
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "POST", Path: "/summarize", RawPath: "/summarize",
			StatusCode: 200, ConsumerID: "acme", TraceID: "trace-sum", SpanID: "req-span", ResponseTimeMs: 900, Sampled: true},
		// Same trace, another route; and the same route earlier in the trace, long finished: neither made the calls.
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(time.Second), Method: "POST", Path: "/other", RawPath: "/other",
			StatusCode: 200, TraceID: "trace-sum", SpanID: "other-span", ResponseTimeMs: 9000, Sampled: true},
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(-30 * time.Minute), Method: "POST", Path: "/summarize", RawPath: "/summarize",
			StatusCode: 200, TraceID: "trace-sum", SpanID: "old-span", ResponseTimeMs: 100, Sampled: true},
	}); err != nil {
		t.Fatal(err)
	}

	type row struct {
		ID         string   `json:"id"`
		Model      string   `json:"response_model"`
		ReqModel   string   `json:"request_model"`
		Path       string   `json:"path"`
		JobName    string   `json:"job_name"`
		Status     string   `json:"status"`
		CostNUSD   *uint64  `json:"cost_nusd"`
		ConsumerID string   `json:"consumer_id"`
		ToolCalls  []string `json:"tool_calls"`
	}
	type list struct {
		Total uint64 `json:"total"`
		Calls []row  `json:"calls"`
	}
	calls := func(q string) list {
		t.Helper()
		var l list
		if code := get(mine.ReadKey, "/api/v1/ai/calls?range=1h&"+q, &l); code != http.StatusOK {
			t.Fatalf("%s: status %d", q, code)
		}
		return l
	}
	all := calls("")
	if all.Total != 4 || len(all.Calls) != 4 || all.Calls[0].JobName != "nightly" || all.Calls[3].Path != "/summarize" {
		t.Fatalf("all: %+v", all)
	}
	if c := all.Calls[3]; c.CostNUSD == nil || *c.CostNUSD != 3_000_000_000 || c.ToolCalls == nil {
		t.Fatalf("first call priced: %+v", c)
	}
	for _, tt := range []struct {
		q    string
		want uint64
	}{
		{"status=error", 1}, {"estimated=true", 1}, {"attribution=job", 1}, {"consumer=acme", 2},
		{"method=post&path=" + url.QueryEscape("/summarize"), 2}, {"provider=openai", 1}, {"model=claude-sonnet-4-5", 3},
		{"app=" + theirs.AppID.String(), 0},
	} {
		if l := calls(tt.q); l.Total != tt.want || len(l.Calls) != int(tt.want) {
			t.Fatalf("%s: total %d (%d rows), want %d", tt.q, l.Total, len(l.Calls), tt.want)
		}
	}
	if l := calls("limit=2&offset=2"); l.Total != 4 || len(l.Calls) != 2 || l.Calls[1].ID != all.Calls[3].ID {
		t.Fatalf("page 2: %+v", l)
	}

	type detail struct {
		Call      row    `json:"call"`
		RequestID string `json:"request_id"`
	}
	var d detail
	if code := get(mine.ReadKey, "/api/v1/ai/calls/"+all.Calls[3].ID, &d); code != http.StatusOK || d.Call.ID != all.Calls[3].ID || d.RequestID == "" {
		t.Fatalf("detail: %d %+v", code, d)
	}
	var req struct {
		Request struct {
			Path   string `json:"path"`
			SpanID string `json:"span_id"`
		} `json:"request"`
	}
	if code := get(mine.ReadKey, "/api/v1/requests/"+d.RequestID, &req); code != http.StatusOK || req.Request.Path != "/summarize" || req.Request.SpanID != "req-span" {
		t.Fatalf("its request: %d %+v", code, req)
	}
	// A call whose request is not kept has none.
	for _, c := range all.Calls {
		if c.Status == "error" {
			if code := get(mine.ReadKey, "/api/v1/ai/calls/"+c.ID, &d); code != http.StatusOK || d.Call.ID != c.ID || d.RequestID != "" {
				t.Fatalf("failed /chat call: %d %+v", code, d)
			}
		}
	}
	// A job's call has no request; another project cannot read the call; a made-up id is not found.
	if code := get(mine.ReadKey, "/api/v1/ai/calls/"+all.Calls[0].ID, &d); code != http.StatusOK || d.RequestID != "" {
		t.Fatalf("job detail: %d %+v", code, d)
	}
	if code := get(theirs.ReadKey, "/api/v1/ai/calls/"+all.Calls[3].ID, &d); code != http.StatusNotFound {
		t.Fatalf("theirs reading mine: %d", code)
	}
	if code := get(mine.ReadKey, "/api/v1/ai/calls/bm9uZQ", &d); code != http.StatusNotFound {
		t.Fatalf("made-up id: %d", code)
	}

	var models struct {
		Models []struct {
			Model         string   `json:"model"`
			Calls         uint64   `json:"calls"`
			CostNUSD      uint64   `json:"cost_nusd"`
			Errors        uint64   `json:"errors"`
			DurationP95Ms *float64 `json:"duration_p95_ms"`
			Endpoints     []struct {
				Path  string `json:"path"`
				Calls uint64 `json:"calls"`
			} `json:"endpoints"`
			Unlinked struct {
				Calls uint64 `json:"calls"`
			} `json:"unlinked"`
		} `json:"models"`
	}
	for _, q := range []string{"range=1h", "range=7d"} {
		if code := get(mine.ReadKey, "/api/v1/ai/models?"+q, &models); code != http.StatusOK {
			t.Fatalf("%s: models status %d", q, code)
		}
		m := models.Models
		if len(m) != 2 || m[0].Model != "claude-sonnet-4-5" || m[0].Calls != 3 || m[0].DurationP95Ms == nil ||
			len(m[0].Endpoints) != 1 || m[0].Endpoints[0].Calls != 2 || m[0].Unlinked.Calls != 1 || m[1].Errors != 1 {
			t.Fatalf("%s: models %+v", q, m)
		}
	}
	// A call stored twice (two ingest replicas) is listed and counted once.
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{call(1, "acme", "POST", "/summarize", "anthropic", "claude-sonnet-4-5", 1_000_000, 0)}); err != nil {
		t.Fatal(err)
	}
	if l := calls(""); l.Total != 4 || len(l.Calls) != 4 {
		t.Fatalf("after a duplicate: total %d, %d rows", l.Total, len(l.Calls))
	}

}
