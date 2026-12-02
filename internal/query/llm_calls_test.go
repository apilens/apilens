package query

import (
	"testing"
	"time"

	"github.com/apilens/apilens/internal/llmprice"
)

func TestUnionMs(t *testing.T) {
	tests := []struct {
		name string
		in   [][2]float64
		want float64
	}{
		{"none", nil, 0},
		{"one", [][2]float64{{0, 100}}, 100},
		// Parallel calls count once (spec E1).
		{"overlapping", [][2]float64{{0, 100}, {50, 150}}, 150},
		{"nested", [][2]float64{{0, 100}, {10, 20}}, 100},
		{"apart", [][2]float64{{0, 10}, {20, 30}}, 20},
		{"unsorted and touching", [][2]float64{{20, 30}, {0, 20}}, 30},
		{"empty interval ignored", [][2]float64{{5, 5}, {0, 1}}, 1},
	}
	for _, tt := range tests {
		if got := unionMs(tt.in); got != tt.want {
			t.Errorf("%s: union = %v, want %v", tt.name, got, tt.want)
		}
	}
}

func TestSummarizeLlmCalls(t *testing.T) {
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	cost := func(n uint64) *uint64 { return &n }
	calls := []LLMCallOut{
		{Timestamp: t0, DurationMs: 400, Usage: llmUsage{Input: 100, CacheRead: 900, Output: 50, Reasoning: 10}, CostNUSD: cost(3000), Status: "ok"},
		{Timestamp: t0.Add(200 * time.Millisecond), DurationMs: 400, Usage: llmUsage{Input: 10}, Status: "error", UsageEstimated: true},
		// After the response: in the cost, not in the time.
		{Timestamp: t0.Add(5 * time.Second), DurationMs: 1000, CostNUSD: cost(7000), AfterResponse: true, Status: "ok"},
		// An overflow row sums many calls' durations: not an interval.
		{Timestamp: t0, DurationMs: 99_000, FinishReason: "overflow", Status: "ok"},
	}
	got := summarizeLlmCalls(calls, t0, 1200)
	want := llmCallsSummary{Calls: 4, Errors: 1, InputTokens: 1010, OutputTokens: 60, CostNUSD: 10000, UnpricedCalls: 2,
		Estimated: 1, AITimeMs: 600, AIShare: 0.5}
	if got != want {
		t.Fatalf("summary = %+v\nwant      %+v", got, want)
	}
	// Intervals are clipped to the request's own window: a call starting
	// before it or running past it counts only inside it, so the share is
	// measured, never capped.
	clipped := summarizeLlmCalls([]LLMCallOut{{Timestamp: t0.Add(-time.Second), DurationMs: 1500}}, t0, 1000)
	if clipped.AITimeMs != 500 || clipped.AIShare != 0.5 {
		t.Fatalf("clipped = %+v", clipped)
	}
	if s := summarizeLlmCalls(nil, t0, 0); s != (llmCallsSummary{}) {
		t.Fatalf("empty = %+v", s)
	}
}

func TestPriceCall(t *testing.T) {
	cat, err := llmprice.Parse([]byte(`{"models":[
	 {"provider":"anthropic","model":"claude-x","operation":"chat","rates":{"":{"input":3,"cache_read":0.3,"output":15}},
	  "tiers":[{"name":"above_200k","min_input_tokens":200000,"rates":{"":{"input":6,"cache_read":0.6,"output":22.5}}}]},
	 {"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":2,"output":8}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	gw := uint64(42)
	tests := []struct {
		name   string
		c      LLMCallOut
		gw     *uint64
		want   *uint64
		source string
	}{
		{"catalog", LLMCallOut{Provider: "anthropic", ResponseModel: "claude-x", Operation: "chat",
			Usage: llmUsage{Input: 1_000_000, CacheRead: 1_000_000, Output: 1_000_000}}, nil, nusdPtr((18_300_000_000)), "catalog"},
		{"context tier", LLMCallOut{Provider: "anthropic", ResponseModel: "claude-x", Operation: "chat", PricingTier: "above_200k",
			Usage: llmUsage{Input: 1_000_000}}, nil, nusdPtr((6_000_000_000)), "catalog"},
		// A dated snapshot the catalog lacks falls back to the model asked for.
		{"alias", LLMCallOut{Provider: "anthropic", RequestModel: "claude-x", ResponseModel: "claude-x-20991231", Operation: "chat",
			Usage: llmUsage{Output: 1_000_000}}, nil, nusdPtr((15_000_000_000)), "catalog"},
		{"gateway cost wins", LLMCallOut{Provider: "openrouter", RequestModel: "whatever", Usage: llmUsage{Input: 5}}, &gw, nusdPtr((42)), "provider"},
		{"approximate", LLMCallOut{Provider: "azure", ResponseModel: "gpt-x", Operation: "chat", Usage: llmUsage{Input: 1_000_000}}, nil, nusdPtr((2_000_000_000)), "approximate"},
		{"unknown model", LLMCallOut{Provider: "openai", RequestModel: "nope", Operation: "chat", Usage: llmUsage{Input: 1}}, nil, nil, "unpriced"},
		{"unpriced unit", LLMCallOut{Provider: "openai", RequestModel: "gpt-x", Operation: "chat", Units: 1, UnitKind: "image"}, nil, nil, "unpriced"},
	}
	for _, tt := range tests {
		got, source := priceCall(&llmprice.Pricer{Catalog: cat}, tt.c, tt.gw)
		if source != tt.source || (got == nil) != (tt.want == nil) || (got != nil && *got != *tt.want) {
			t.Errorf("%s: cost = %v %q, want %v %q", tt.name, deref(got), source, deref(tt.want), tt.source)
		}
	}
	if got, source := priceCall(nil, LLMCallOut{Provider: "openai", RequestModel: "gpt-x"}, nil); got != nil || source != "unpriced" {
		t.Errorf("no catalog: %v %q", got, source)
	}
}

func nusdPtr(v uint64) *uint64 { return &v }

func deref(p *uint64) any {
	if p == nil {
		return nil
	}
	return *p
}
