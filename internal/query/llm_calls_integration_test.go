//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestRequestDetailLlmCalls checks the LLM calls of GET /api/v1/requests/{id}:
// the trace's calls, priced (catalog, gateway, unknown), never another
// project's, present even when the request's spans were sampled out, and
// summed with the AI share of the request's time.
func TestRequestDetailLlmCalls(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	const trace = "cccc0000000000000000000000000001"
	ins := pipeline.ClickHouseInserters(conn)
	at := now.Add(-time.Minute)
	if err := ins.Requests(ctx, []pipeline.RequestRow{{
		ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "POST",
		Path: "/summarize", RawPath: "/summarize", StatusCode: 200, ResponseTimeMs: 1000, TraceID: trace,
		SpanID: "00000000000000a1", Sampled: false, // spans sampled out: AI calls still show
	}}); err != nil {
		t.Fatal(err)
	}
	gateway := uint64(1_234_000)
	ttft := 120.0
	call := func(offset time.Duration, f func(*pipeline.LlmCallRow)) pipeline.LlmCallRow {
		r := pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production",
			Timestamp: at.Add(offset), TraceID: trace, Attribution: "request", Method: "POST", Path: "/summarize",
			Status: "ok", Attempt: 1, CaptureLayer: "http"}
		f(&r)
		return r
	}
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{
		call(0, func(r *pipeline.LlmCallRow) {
			r.SpanID, r.Provider, r.RequestModel, r.ResponseModel, r.Operation = "00000000000000b1", "anthropic", "claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "chat"
			r.InputTokens, r.CacheRead, r.OutputTokens, r.DurationMs = 1000, 2000, 500, 400
			r.Streaming, r.TTFTMs, r.ToolCalls = true, &ttft, []string{"search"}
		}),
		call(200*time.Millisecond, func(r *pipeline.LlmCallRow) {
			r.Provider, r.RequestModel, r.Operation, r.InputTokens, r.DurationMs = "openrouter", "anthropic/claude-sonnet-4.5", "chat", 10, 400
			r.ProviderCostNUSD = &gateway
		}),
		call(300*time.Millisecond, func(r *pipeline.LlmCallRow) {
			r.Provider, r.RequestModel, r.Operation, r.InputTokens, r.DurationMs = "openai", "my-finetune-nobody-knows", "chat", 5, 50
			r.Status, r.ErrorType = "error", "rate_limit_error"
		}),
		// Another project on the same trace id never shows.
		{ProjectID: theirs.ProjectID, AppID: theirs.AppID, Environment: "production", Timestamp: at, TraceID: trace,
			Provider: "openai", RequestModel: "gpt-4o", Operation: "chat", Status: "ok", Attempt: 1},
	}); err != nil {
		t.Fatal(err)
	}

	var ids struct {
		Requests []struct {
			ID string `json:"id"`
		} `json:"requests"`
	}
	if code := get(mine.ReadKey, "/api/v1/requests?range=1h", &ids); code != http.StatusOK || len(ids.Requests) != 1 {
		t.Fatalf("request log = %d %+v", code, ids)
	}
	var d struct {
		Spans    []any `json:"spans"`
		LlmCalls []struct {
			SpanID        string   `json:"span_id"`
			Provider      string   `json:"provider"`
			ResponseModel string   `json:"response_model"`
			CostNUSD      *uint64  `json:"cost_nusd"`
			CostSource    string   `json:"cost_source"`
			Status        string   `json:"status"`
			TTFTMs        *float64 `json:"ttft_ms"`
			ToolCalls     []string `json:"tool_calls"`
			Usage         struct {
				Input, CacheRead, Output uint64
			} `json:"usage"`
		} `json:"llm_calls"`
		LlmSummary struct {
			Calls         int     `json:"calls"`
			Errors        int     `json:"errors"`
			CostNUSD      uint64  `json:"cost_nusd"`
			UnpricedCalls int     `json:"unpriced_calls"`
			InputTokens   uint64  `json:"input_tokens"`
			AITimeMs      float64 `json:"ai_time_ms"`
			AIShare       float64 `json:"ai_share"`
		} `json:"llm_summary"`
	}
	if code := get(mine.ReadKey, "/api/v1/requests/"+url.PathEscape(ids.Requests[0].ID), &d); code != http.StatusOK {
		t.Fatalf("detail status %d", code)
	}
	if len(d.LlmCalls) != 3 {
		t.Fatalf("llm_calls = %+v", d.LlmCalls)
	}
	first, gw, unknown := d.LlmCalls[0], d.LlmCalls[1], d.LlmCalls[2]
	// claude-sonnet-4-5 at $3 in, $0.30 cache read, $15 out per M:
	// 1000×3 + 2000×0.3 + 500×15 = 11,100 per M tokens = $0.0111.
	if first.CostSource != "catalog" || first.CostNUSD == nil || *first.CostNUSD != 11_100_000 ||
		first.SpanID != "00000000000000b1" || first.TTFTMs == nil || *first.TTFTMs != 120 || first.ToolCalls[0] != "search" {
		t.Fatalf("priced call = %+v (cost %v)", first, deref(first.CostNUSD))
	}
	if gw.CostSource != "provider" || *gw.CostNUSD != 1_234_000 {
		t.Fatalf("gateway call = %+v", gw)
	}
	if unknown.CostSource != "unpriced" || unknown.CostNUSD != nil || unknown.Status != "error" {
		t.Fatalf("unknown model = %+v", unknown)
	}
	s := d.LlmSummary
	// 0–400 ms and 200–600 ms overlap: 600 ms; the 300–350 ms call is inside it.
	if s.Calls != 3 || s.Errors != 1 || s.UnpricedCalls != 1 || s.CostNUSD != 11_100_000+1_234_000 ||
		s.InputTokens != 3015 || s.AITimeMs != 600 || s.AIShare != 0.6 {
		t.Fatalf("summary = %+v", s)
	}
	if len(d.Spans) != 0 {
		t.Fatalf("spans = %v", d.Spans)
	}
}

func deref(p *uint64) any {
	if p == nil {
		return nil
	}
	return *p
}
