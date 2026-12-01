package ingest

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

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
		"explicit error status":           {`,"status":"ERROR"`, func(r pipeline.LlmCallRow) bool { return r.Status == "error" }},
		"tool calls capped": {`,"tool_calls":[` + strings.TrimSuffix(strings.Repeat(`"t",`, 40), ",") + `]`, func(r pipeline.LlmCallRow) bool {
			return len(r.ToolCalls) == maxLlmToolCalls
		}},
		"response id capped": {`,"response_id":"` + strings.Repeat("r", 500) + `"`, func(r pipeline.LlmCallRow) bool {
			return len(r.ResponseID) == maxLlmLabelChars
		}},
		"token bucket at the cap": {`,"usage":{"output":4294967296}`, func(r pipeline.LlmCallRow) bool { return r.OutputTokens == 1<<32 }},
		"unknown capture layer":   {`,"capture_layer":"magic"`, func(r pipeline.LlmCallRow) bool { return r.CaptureLayer == "client" }},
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
		"bad span id":     {llmBody(`,"span_id":"zz"`), "span_id"},
		"huge cost":       {llmBody(`,"provider_cost_usd":1000001`), "provider_cost_usd"},
		"huge units":      {llmBody(`,"units":1e12,"unit_kind":"image"`), "units"},
		"units, no kind":  {llmBody(`,"units":2`), "unit_kind is required"},
		"older than 7d":   {strings.Replace(llmBody(""), "2026-10-22T11:59:00Z", "2026-10-14T11:59:00Z", 1), "older than 7 days"},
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

	four := `{"llm_calls":[` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o","response_id":"chatcmpl-1"},` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o","response_id":"chatcmpl-1"},` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o"},` +
		`{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o"}]}`
	// A duplicate is already stored: accepted, not lost, and written once.
	rec := post(t, mux, "/v1/llm-calls", four, nil)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"accepted":4}` || len(sink.llmCalls) != 3 {
		t.Fatalf("same batch: got %d %s, %d rows; want accepted 4, the repeated response id stored once and both id-less calls", rec.Code, rec.Body, len(sink.llmCalls))
	}
	// A failed write is forgotten: the SDK's retry is stored.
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
	later := strings.ReplaceAll(retry, "2026-10-22T11:59:00Z", "2026-10-22T12:10:00Z")
	if rec := post(t, mux, "/v1/llm-calls", later, nil); rec.Code != http.StatusOK || len(sink.llmCalls) != 5 {
		t.Fatalf("after window: got %d %s, %d rows", rec.Code, rec.Body, len(sink.llmCalls))
	}
}

func TestLlmDedupe(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	now := fixedNow
	var d llmDedupe

	dup, reserved := d.reserve(a, []string{"r1", "r1", ""}, now)
	if dup[0] || !dup[1] || dup[2] || len(reserved) != 1 {
		t.Fatalf("first batch: dup %v reserved %d", dup, len(reserved))
	}
	// The key is scoped to the project: another project's same id is new.
	if dup, _ := d.reserve(b, []string{"r1"}, now); dup[0] {
		t.Fatal("another project's response id taken for a duplicate")
	}
	// Still remembered after a half-window shift into the previous generation.
	if dup, _ := d.reserve(a, []string{"r1"}, now.Add(6*time.Minute)); !dup[0] {
		t.Fatal("forgotten after a half-window rotation")
	}
	// Gone once both generations expire, including ids added just before the gap.
	d.reserve(a, []string{"r3"}, now.Add(7*time.Minute))
	if dup, _ := d.reserve(a, []string{"r1", "r3"}, now.Add(20*time.Minute)); dup[0] || dup[1] {
		t.Fatalf("remembered past the window: %v", dup)
	}
	// A released key (failed write) is new again.
	_, keys := d.reserve(a, []string{"r2"}, now.Add(20*time.Minute))
	d.release(a, keys)
	if dup, _ := d.reserve(a, []string{"r2"}, now.Add(20*time.Minute)); dup[0] {
		t.Fatal("released key still remembered")
	}
	// Also after a rotation moved the reserved key into the previous generation.
	_, keys = d.reserve(a, []string{"r4"}, now.Add(20*time.Minute))
	d.shift(now.Add(20 * time.Minute))
	d.release(a, keys)
	if dup, _ := d.reserve(a, []string{"r4"}, now.Add(20*time.Minute)); dup[0] {
		t.Fatal("released key still remembered after a rotation")
	}
}

// One project sending many ids stops being remembered at its own cap
// instead of rotating every project's window away.
func TestLlmDedupePerProjectCap(t *testing.T) {
	noisy, quiet := uuid.New(), uuid.New()
	var d llmDedupe
	d.reserve(quiet, []string{"keep-me"}, fixedNow)
	ids := make([]string, llmDedupeProject+10)
	for i := range ids {
		ids[i] = "id-" + strconv.Itoa(i)
	}
	d.reserve(noisy, ids, fixedNow)
	if got := d.perProj[noisy]; got != llmDedupeProject {
		t.Fatalf("noisy project remembered %d ids, cap %d", got, llmDedupeProject)
	}
	if dup, _ := d.reserve(quiet, []string{"keep-me"}, fixedNow); !dup[0] {
		t.Fatal("another project's id was flushed")
	}
	if len(d.cur) > llmDedupeEntries {
		t.Fatalf("generation holds %d entries, cap %d", len(d.cur), llmDedupeEntries)
	}
}

// The path is redacted like a request's raw_path, and a privacy policy
// that cannot be read refuses the batch rather than storing it unmasked.
func TestLlmCallsPrivacy(t *testing.T) {
	sink := &fakeSink{}
	body := llmBody(`,"method":"GET","path":"/login?access_token=abc123"`)
	rec := post(t, newPrivacyEdge(t, fakePolicies{}, sink), "/v1/llm-calls", body, nil)
	if rec.Code != http.StatusOK || len(sink.llmCalls) != 1 {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
	assertNoSecrets(t, "llm call path", sink.llmCalls[0].Path, "abc123")

	sink = &fakeSink{}
	rec = post(t, newPrivacyEdge(t, fakePolicies{err: errors.New("down")}, sink), "/v1/llm-calls", body, nil)
	if rec.Code != http.StatusServiceUnavailable || len(sink.llmCalls) != 0 {
		t.Fatalf("policy down: got %d, %d rows", rec.Code, len(sink.llmCalls))
	}
}
