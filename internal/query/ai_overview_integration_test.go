//go:build integration

package query_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestAIOverview checks GET /api/v1/ai/presence and /api/v1/ai/overview: the
// window's LLM calls priced and split by model, endpoint and consumer, from
// the 1m rollup (1h) and the hourly ones (7d), never another project's.
func TestAIOverview(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	type presence struct {
		HasCalls bool `json:"has_calls"`
	}
	var pr presence
	if code := get(mine.ReadKey, "/api/v1/ai/presence", &pr); code != http.StatusOK || pr.HasCalls {
		t.Fatalf("before any call: %d %+v", code, pr)
	}

	ins := pipeline.ClickHouseInserters(conn)
	now := time.Now().UTC()
	at := now.Truncate(time.Hour).Add(time.Minute)
	if now.Sub(at) > 50*time.Minute || now.Before(at) {
		at = now.Add(-2 * time.Minute)
	}
	ttft := 120.0
	call := func(consumer, method, path, provider, model string, in, out uint64) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			Attribution: "request", Method: method, Path: path, ConsumerID: consumer, Provider: provider, RequestModel: model,
			Operation: "chat", InputTokens: in, OutputTokens: out, Status: "ok", Attempt: 1, DurationMs: 400}
	}
	streamed := call("acme", "POST", "/summarize", "anthropic", "claude-sonnet-4-5", 1_000_000, 0)
	streamed.TTFTMs, streamed.Streaming = &ttft, true
	failed := call("globex", "POST", "/chat", "openai", "nobody-knows-this-model", 10, 5)
	failed.Status, failed.DurationMs = "error", 2000
	job := call("", "", "", "anthropic", "claude-sonnet-4-5", 0, 100_000)
	job.Attribution, job.JobName = "job", "nightly"
	other := call("acme", "POST", "/summarize", "openai", "gpt-4o", 1000, 0)
	other.ProjectID, other.AppID = theirs.ProjectID, theirs.AppID
	// Another project's call does not offer AI to this one.
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{other}); err != nil {
		t.Fatal(err)
	}
	if code := get(mine.ReadKey, "/api/v1/ai/presence", &pr); code != http.StatusOK || pr.HasCalls {
		t.Fatalf("only theirs has calls: %d %+v", code, pr)
	}
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{
		streamed, // $3
		call("acme", "POST", "/chat", "anthropic", "claude-sonnet-4-5", 0, 100_000), // $1.50
		failed, // unpriced
		job,    // $1.50, no endpoint, no consumer
	}); err != nil {
		t.Fatal(err)
	}
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "POST", Path: "/summarize", RawPath: "/summarize", StatusCode: 200, ConsumerID: "acme", ConsumerName: "Acme", Sampled: true},
	}); err != nil {
		t.Fatal(err)
	}
	if code := get(mine.ReadKey, "/api/v1/ai/presence", &pr); code != http.StatusOK || !pr.HasCalls {
		t.Fatalf("after calls: %d %+v", code, pr)
	}

	type spend struct {
		Calls         uint64 `json:"calls"`
		CostNUSD      uint64 `json:"cost_nusd"`
		UnpricedCalls uint64 `json:"unpriced_calls"`
	}
	type overview struct {
		Totals        spend    `json:"totals"`
		Errors        uint64   `json:"errors"`
		DurationP95Ms *float64 `json:"duration_p95_ms"`
		TTFTP95Ms     *float64 `json:"ttft_p95_ms"`
		Models        []struct {
			Model string `json:"model"`
			spend
			Errors uint64 `json:"errors"`
		} `json:"models"`
		Endpoints []struct {
			Method, Path string
			spend
		} `json:"endpoints"`
		Unlinked  spend `json:"unlinked"`
		Consumers []struct {
			ConsumerID   string `json:"consumer_id"`
			ConsumerName string `json:"consumer_name"`
			spend
		} `json:"consumers"`
		Unpriced []struct {
			Model string `json:"model"`
			Calls uint64 `json:"calls"`
		} `json:"unpriced"`
	}
	window := "from=" + at.Add(-30*time.Minute).Truncate(time.Minute).Format(time.RFC3339) + "&to=" + at.Add(30*time.Minute).Truncate(time.Minute).Format(time.RFC3339)
	for _, q := range []string{"range=1h", "range=7d", window, "range=1h&app=" + mine.AppID.String()} {
		var o overview
		if code := get(mine.ReadKey, "/api/v1/ai/overview?"+q, &o); code != http.StatusOK {
			t.Fatalf("%s: status %d", q, code)
		}
		if o.Totals.Calls != 4 || o.Totals.CostNUSD != 6_000_000_000 || o.Totals.UnpricedCalls != 1 || o.Errors != 1 {
			t.Fatalf("%s: totals %+v errors %d", q, o.Totals, o.Errors)
		}
		if o.DurationP95Ms == nil || *o.DurationP95Ms < 400 || o.TTFTP95Ms == nil {
			t.Fatalf("%s: latency p95 %v ttft %v", q, o.DurationP95Ms, o.TTFTP95Ms)
		}
		if len(o.Models) != 2 || o.Models[0].Model != "claude-sonnet-4-5" || o.Models[0].Calls != 3 || o.Models[1].Errors != 1 {
			t.Fatalf("%s: models %+v", q, o.Models)
		}
		if len(o.Unpriced) != 1 || o.Unpriced[0].Model != "nobody-knows-this-model" || o.Unpriced[0].Calls != 1 {
			t.Fatalf("%s: unpriced %+v", q, o.Unpriced)
		}
		if len(o.Endpoints) != 2 || o.Endpoints[0].Path != "/summarize" || o.Endpoints[0].CostNUSD != 3_000_000_000 || o.Endpoints[1].Calls != 2 {
			t.Fatalf("%s: endpoints %+v", q, o.Endpoints)
		}
		if o.Unlinked.Calls != 1 || o.Unlinked.CostNUSD != 1_500_000_000 {
			t.Fatalf("%s: unlinked %+v", q, o.Unlinked)
		}
		if len(o.Consumers) != 2 || o.Consumers[0].ConsumerID != "acme" || o.Consumers[0].ConsumerName != "Acme" || o.Consumers[0].CostNUSD != 4_500_000_000 {
			t.Fatalf("%s: consumers %+v", q, o.Consumers)
		}
	}
	// Another environment, and another project's app, have none; a malformed app is refused.
	var o overview
	if code := get(mine.ReadKey, "/api/v1/ai/overview?range=1h&app="+theirs.AppID.String(), &o); code != http.StatusOK || o.Totals.Calls != 0 {
		t.Fatalf("their app: %d %+v", code, o.Totals)
	}
	if code := get(mine.ReadKey, "/api/v1/ai/overview?range=1h&app=nope", &o); code != http.StatusUnprocessableEntity {
		t.Fatalf("malformed app: %d", code)
	}
	if code := get(mine.ReadKey, "/api/v1/ai/overview?range=1h&env=staging", &o); code != http.StatusOK || o.Totals.Calls != 0 || o.DurationP95Ms != nil {
		t.Fatalf("staging: %d %+v", code, o.Totals)
	}
	if code := get(theirs.ReadKey, "/api/v1/ai/overview?range=1h", &o); code != http.StatusOK || o.Totals.Calls != 1 {
		t.Fatalf("theirs: %d %+v", code, o.Totals)
	}
}
