package ingest

import (
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

const validLlmCall = `{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z",
 "trace_id":"4BF92F3577B34DA6A3CE929D0E0E4736","span_id":"00f067aa0ba902b7","response_id":"msg_01",
 "method":"post","path":"/summarize","consumer_id":"acme","consumer_name":"Acme","consumer_group":"enterprise",
 "provider":"Anthropic","request_model":"claude-sonnet-4-5","response_model":"claude-sonnet-4-5-20250929",
 "operation":"chat","usage":{"input":1200,"cache_read":3000,"cache_write_5m":100,"output":410,"reasoning":50},
 "status":"ok","finish_reason":"END_TURN","streaming":true,"ttft_ms":312.5,"duration_ms":2100,
 "tool_calls":["search","  ","lookup"],"capture_layer":"client","sdk":"apilenss/0.6.0","release":"v1.2.3"}]}`

func TestLlmCallsHappyPath(t *testing.T) {
	sink := &fakeSink{}
	rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/llm-calls", validLlmCall, nil)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"accepted":1}` {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	row := sink.llmCalls[0]
	if row.ProjectID != testProject || row.AppID != testApp || row.Environment != "production" {
		t.Errorf("ids: %+v", row)
	}
	if row.Attribution != "request" || row.Method != http.MethodPost || row.Path != "/summarize" || row.ConsumerID != "acme" {
		t.Errorf("attribution: %+v", row)
	}
	if row.Provider != "anthropic" || row.ResponseModel != "claude-sonnet-4-5-20250929" || row.Operation != "chat" {
		t.Errorf("model: %+v", row)
	}
	if row.InputTokens != 1200 || row.CacheRead != 3000 || row.CacheWrite5m != 100 || row.OutputTokens != 410 || row.ReasoningTokens != 50 {
		t.Errorf("tokens: %+v", row)
	}
	if row.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || row.ResponseID != "msg_01" {
		t.Errorf("ids: %q %q", row.TraceID, row.ResponseID)
	}
	if row.Status != "ok" || row.FinishReason != "end_turn" || !row.Streaming || row.TTFTMs == nil || *row.TTFTMs != 312.5 {
		t.Errorf("status: %+v", row)
	}
	if strings.Join(row.ToolCalls, ",") != "search,lookup" || row.Attempt != 1 || row.CaptureLayer != "client" {
		t.Errorf("tools/attempt/layer: %v %d %q", row.ToolCalls, row.Attempt, row.CaptureLayer)
	}
	// No gateway cost: the query layer prices the buckets.
	if row.ProviderCostNUSD != nil || row.PricingTier != "" {
		t.Errorf("cost: %v tier %q", row.ProviderCostNUSD, row.PricingTier)
	}
}

func llmBody(fields string) string {
	return `{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o"` + fields + `}]}`
}

func TestLlmCallsNormalisation(t *testing.T) {
	tests := map[string]struct {
		fields string
		check  func(pipeline.LlmCallRow) bool
	}{
		"job attribution derived": {`,"job_name":"nightly_digest"`, func(r pipeline.LlmCallRow) bool {
			return r.Attribution == "job" && r.JobName == "nightly_digest"
		}},
		"no endpoint, no job": {``, func(r pipeline.LlmCallRow) bool { return r.Attribution == "none" }},
		"sdk attribution kept": {`,"attribution":"Propagated","method":"GET","path":"/x"`, func(r pipeline.LlmCallRow) bool {
			return r.Attribution == "propagated"
		}},
		"unknown operation": {`,"operation":"telepathy"`, func(r pipeline.LlmCallRow) bool { return r.Operation == "other" }},
		"default operation": {``, func(r pipeline.LlmCallRow) bool { return r.Operation == "chat" }},
		"error type implies error": {`,"error_type":"rate_limit_error"`, func(r pipeline.LlmCallRow) bool {
			return r.Status == "error"
		}},
		"gateway cost in nano-USD": {`,"provider_cost_usd":0.0123`, func(r pipeline.LlmCallRow) bool {
			return r.ProviderCostNUSD != nil && *r.ProviderCostNUSD == 12_300_000
		}},
		"zero gateway cost kept, not null": {`,"provider_cost_usd":0`, func(r pipeline.LlmCallRow) bool {
			return r.ProviderCostNUSD != nil && *r.ProviderCostNUSD == 0
		}},
		"service tier mapped":             {`,"service_tier":"Scale"`, func(r pipeline.LlmCallRow) bool { return r.ServiceTier == "priority" }},
		"attempt clamped":                 {`,"attempt":0`, func(r pipeline.LlmCallRow) bool { return r.Attempt == 1 }},
		"unit kind dropped without units": {`,"unit_kind":"image"`, func(r pipeline.LlmCallRow) bool { return r.UnitKind == "" }},
		"negative ttft dropped":           {`,"ttft_ms":-1`, func(r pipeline.LlmCallRow) bool { return r.TTFTMs == nil }},
		"unknown capture layer":           {`,"capture_layer":"magic"`, func(r pipeline.LlmCallRow) bool { return r.CaptureLayer == "client" }},
		"response model only": {`,"request_model":"","response_model":"gpt-4o-2024-08-06"`, func(r pipeline.LlmCallRow) bool {
			return r.RequestModel == "" && r.ResponseModel == "gpt-4o-2024-08-06"
		}},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			sink := &fakeSink{}
			rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/llm-calls", llmBody(tt.fields), nil)
			if rec.Code != http.StatusOK || len(sink.llmCalls) != 1 {
				t.Fatalf("got %d %s", rec.Code, rec.Body)
			}
			if !tt.check(sink.llmCalls[0]) {
				t.Fatalf("row = %+v", sink.llmCalls[0])
			}
		})
	}
}

func TestLlmCallsInvalid(t *testing.T) {
	tests := map[string]struct{ body, contains string }{
		"no provider":     {`{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","request_model":"m"}]}`, "provider is required"},
		"no model":        {`{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai"}]}`, "request_model or response_model"},
		"no timestamp":    {`{"llm_calls":[{"app_id":"storefront","provider":"openai","request_model":"m"}]}`, "timestamp"},
		"negative tokens": {llmBody(`,"usage":{"input":-1}`), "usage buckets"},
		"huge tokens":     {llmBody(`,"usage":{"output":99999999999}`), "usage buckets"},
		"negative units":  {llmBody(`,"units":-2`), "units"},
		"negative cost":   {llmBody(`,"provider_cost_usd":-0.1`), "provider_cost_usd"},
		"bad trace id":    {llmBody(`,"trace_id":"xyz"`), "trace_id"},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			sink := &fakeSink{}
			rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/llm-calls", tt.body, nil)
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), tt.contains) || len(sink.llmCalls) != 0 {
				t.Fatalf("got %d %s, %d rows", rec.Code, rec.Body, len(sink.llmCalls))
			}
		})
	}
}

// A long-context call is stored with its pricing tier so the rollups price
// it at the tier's rate.
func TestLlmCallsPricingTier(t *testing.T) {
	sink := &fakeSink{}
	body := `{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"gemini",
	 "request_model":"gemini-2.5-pro","usage":{"input":150000,"cache_read":60000,"output":10}}]}`
	if rec := post(t, newEdge(t, fakeVerifier{}, sink), "/v1/llm-calls", body, nil); rec.Code != http.StatusOK {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	if got := sink.llmCalls[0].PricingTier; got != "above_200k" {
		t.Fatalf("pricing tier = %q, want above_200k (input and cache reads together pass 200k)", got)
	}
}

func TestLlmCallsDedupe(t *testing.T) {
	sink := &fakeSink{}
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	now := fixedNow
	e.now = func() time.Time { return now }
	mux := http.NewServeMux()
	e.Register(mux)

	two := `{"llm_calls":[` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o","response_id":"chatcmpl-1"},` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o","response_id":"chatcmpl-1"},` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o"},` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o"}]}`
	if rec := post(t, mux, "/v1/llm-calls", two, nil); rec.Code != http.StatusOK || len(sink.llmCalls) != 3 {
		t.Fatalf("same batch: got %d %s, %d rows; want the repeated response id once and both id-less calls", rec.Code, rec.Body, len(sink.llmCalls))
	}
	// A failed write is not remembered: the SDK's retry is stored.
	sink.err = pipeline.ErrOverloaded
	retry := llmBody(`,"response_id":"chatcmpl-2"`)
	if rec := post(t, mux, "/v1/llm-calls", retry, nil); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("overloaded: got %d", rec.Code)
	}
	sink.err = nil
	if rec := post(t, mux, "/v1/llm-calls", retry, nil); rec.Code != http.StatusOK || len(sink.llmCalls) != 4 {
		t.Fatalf("retry: got %d, %d rows", rec.Code, len(sink.llmCalls))
	}
	// A second instrumentation reporting the stored call later is dropped.
	if rec := post(t, mux, "/v1/llm-calls", retry, nil); rec.Code != http.StatusOK || len(sink.llmCalls) != 4 {
		t.Fatalf("duplicate: got %d, %d rows", rec.Code, len(sink.llmCalls))
	}
	// Past the window it is stored again.
	now = now.Add(llmDedupeWindow + time.Minute)
	if rec := post(t, mux, "/v1/llm-calls", retry, nil); rec.Code != http.StatusOK || len(sink.llmCalls) != 5 {
		t.Fatalf("after window: got %d, %d rows", rec.Code, len(sink.llmCalls))
	}
}

func TestLlmDedupeBounded(t *testing.T) {
	var d llmDedupe
	now := fixedNow
	keys := make([]string, llmDedupeEntries+1)
	for i := range keys {
		keys[i] = string(rune('a'+i%26)) + strings.Repeat("x", i%7) + time.Duration(i).String()
	}
	d.add(keys, now)
	if len(d.cur) > llmDedupeEntries {
		t.Fatalf("current generation holds %d entries, cap %d", len(d.cur), llmDedupeEntries)
	}
}
