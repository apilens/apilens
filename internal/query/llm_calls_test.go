package query

import (
	"testing"
	"time"

	"github.com/apilens/apilens/internal/llmprice"
)

func TestUnionMs(t *testing.T) {
	type iv struct{ a, b float64 }
	b := func(v iv) (float64, float64) { return v.a, v.b }
	tests := []struct {
		name string
		in   []iv
		want float64
	}{
		{"none", nil, 0},
		{"one", []iv{{0, 100}}, 100},
		// Parallel calls count once (spec E1).
		{"overlapping", []iv{{0, 100}, {50, 150}}, 150},
		{"nested", []iv{{0, 100}, {10, 20}}, 100},
		{"apart", []iv{{0, 10}, {20, 30}}, 20},
		{"unsorted and touching", []iv{{20, 30}, {0, 20}}, 30},
		{"empty interval ignored", []iv{{5, 5}, {0, 1}}, 1},
	}
	for _, tt := range tests {
		if got := unionMs(tt.in, b); got != tt.want {
			t.Errorf("%s: union = %v, want %v", tt.name, got, tt.want)
		}
	}
}

func TestSummarizeLlmCalls(t *testing.T) {
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	cost := func(n uint64) *uint64 { return &n }
	calls := []llmCallOut{
		{Timestamp: t0, DurationMs: 400, Usage: llmUsage{Input: 100, CacheRead: 900, Output: 50, Reasoning: 10}, CostNUSD: cost(3000), Status: "ok"},
		{Timestamp: t0.Add(200 * time.Millisecond), DurationMs: 400, Usage: llmUsage{Input: 10}, Status: "error", UsageEstimated: true},
		// After the response: in the cost, not in the time.
		{Timestamp: t0.Add(5 * time.Second), DurationMs: 1000, CostNUSD: cost(7000), AfterResponse: true, Status: "ok"},
	}
	got := summarizeLlmCalls(calls, 1200)
	want := llmCallsSummary{Calls: 3, Errors: 1, InputTokens: 1010, OutputTokens: 60, CostNUSD: 10000, UnpricedCalls: 1,
		Estimated: 1, AITimeMs: 600, AIShare: 0.5}
	if got != want {
		t.Fatalf("summary = %+v\nwant      %+v", got, want)
	}
	if s := summarizeLlmCalls(calls[:1], 100); s.AIShare != 1 {
		t.Fatalf("share = %v, want capped at 1", s.AIShare)
	}
	if s := summarizeLlmCalls(nil, 0); s != (llmCallsSummary{}) {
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
		c      llmCallOut
		gw     *uint64
		want   *uint64
		source string
	}{
		{"catalog", llmCallOut{Provider: "anthropic", ResponseModel: "claude-x", Operation: "chat",
			Usage: llmUsage{Input: 1_000_000, CacheRead: 1_000_000, Output: 1_000_000}}, nil, nusdPtr((18_300_000_000)), "catalog"},
		{"context tier", llmCallOut{Provider: "anthropic", ResponseModel: "claude-x", Operation: "chat", PricingTier: "above_200k",
			Usage: llmUsage{Input: 1_000_000}}, nil, nusdPtr((6_000_000_000)), "catalog"},
		// A dated snapshot the catalog lacks falls back to the model asked for.
		{"alias", llmCallOut{Provider: "anthropic", RequestModel: "claude-x", ResponseModel: "claude-x-20991231", Operation: "chat",
			Usage: llmUsage{Output: 1_000_000}}, nil, nusdPtr((15_000_000_000)), "catalog"},
		{"gateway cost wins", llmCallOut{Provider: "openrouter", RequestModel: "whatever", Usage: llmUsage{Input: 5}}, &gw, nusdPtr((42)), "provider"},
		{"approximate", llmCallOut{Provider: "azure", ResponseModel: "gpt-x", Operation: "chat", Usage: llmUsage{Input: 1_000_000}}, nil, nusdPtr((2_000_000_000)), "approximate"},
		{"unknown model", llmCallOut{Provider: "openai", RequestModel: "nope", Operation: "chat", Usage: llmUsage{Input: 1}}, nil, nil, "unpriced"},
		{"unpriced unit", llmCallOut{Provider: "openai", RequestModel: "gpt-x", Operation: "chat", Units: 1, UnitKind: "image"}, nil, nil, "unpriced"},
	}
	for _, tt := range tests {
		got, source := priceCall(cat, tt.c, tt.gw)
		if source != tt.source || (got == nil) != (tt.want == nil) || (got != nil && *got != *tt.want) {
			t.Errorf("%s: cost = %v %q, want %v %q", tt.name, deref(got), source, deref(tt.want), tt.source)
		}
	}
	if got, source := priceCall(nil, llmCallOut{Provider: "openai", RequestModel: "gpt-x"}, nil); got != nil || source != "unpriced" {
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
