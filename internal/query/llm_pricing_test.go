package query

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/llmprice"
)

func TestPriceSegment(t *testing.T) {
	if sql, bounds := priceSegment(&llmprice.Pricer{Overrides: []llmprice.Override{{Provider: "openai"}}}, "bucket"); sql != "" || bounds != nil {
		t.Fatalf("no boundary: %q %v", sql, bounds)
	}
	d1 := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	d2 := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	pr := &llmprice.Pricer{Overrides: []llmprice.Override{{EffectiveFrom: d2}, {EffectiveFrom: d1}, {}}}
	sql, bounds := priceSegment(pr, "timestamp")
	want := "toUInt32(multiIf(toUnixTimestamp(timestamp) < 1788220800, 0, toUnixTimestamp(timestamp) < 1793491200, 1, 2))"
	if sql != want {
		t.Fatalf("segment = %s\nwant      %s", sql, want)
	}
	for seg, at := range []time.Time{{}, d1, d2, {}} {
		if got := segmentStart(bounds, uint32(seg)); !got.Equal(at) {
			t.Errorf("segmentStart(%d) = %v, want %v", seg, got, at)
		}
	}
}

func TestPriceCallOverride(t *testing.T) {
	cat, err := llmprice.Parse([]byte(`{"models":[{"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":2,"output":8}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	from := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	pr := &llmprice.Pricer{Catalog: cat, Overrides: []llmprice.Override{{Provider: "openai", Kind: llmprice.KindDiscount, DiscountPct: 25, EffectiveFrom: from}}}
	c := LLMCallOut{Provider: "openai", RequestModel: "gpt-x", Operation: "chat", Usage: llmUsage{Input: 1_000_000}}
	c.Timestamp = from.Add(-time.Hour)
	if got, src := priceCall(pr, c, nil); got == nil || *got != 2e9 || src != "catalog" {
		t.Fatalf("before the override: %v %s", deref(got), src)
	}
	c.Timestamp = from.Add(time.Hour)
	if got, src := priceCall(pr, c, nil); got == nil || *got != 1_500_000_000 || src != "override" {
		t.Fatalf("after the override: %v %s", deref(got), src)
	}
	gw := uint64(7)
	if got, src := priceCall(pr, c, &gw); got == nil || *got != 7 || src != "provider" {
		t.Fatalf("a gateway's cost is never overridden: %v %s", deref(got), src)
	}
	// A rollup group priced at its period's start agrees with the call.
	g := llmPriceGroup{Provider: "openai", Model: "gpt-x", Operation: "chat", CostSource: "catalog", Calls: 2, Usage: llmUsage{Input: 2_000_000}}
	if sp := g.spend(pr, from, 0); sp.CostNUSD != 3e9 || sp.UnpricedCalls != 0 {
		t.Fatalf("group in the override's period: %+v", sp)
	}
	if sp := g.spend(pr, time.Time{}, 0); sp.CostNUSD != 4e9 {
		t.Fatalf("group before it: %+v", sp)
	}
}

func TestApplyPriceExplainsUnpriced(t *testing.T) {
	cat, err := llmprice.Parse([]byte(`{"models":[{"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":2,"output":8}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	in := 1.0
	pr := &llmprice.Pricer{Catalog: cat, Overrides: []llmprice.Override{
		{Provider: "selfhosted", Model: "acme", Kind: llmprice.KindPrice, Rates: llmprice.Rates{Input: &in}},
		{Provider: "azure", Kind: llmprice.KindDiscount, DiscountPct: 50},
	}}
	// A successful call that reported no usage is unpriced, not $0.00.
	c := LLMCallOut{Provider: "openai", RequestModel: "gpt-x", Operation: "chat", Status: "ok"}
	applyPrice(&c, pr, nil)
	if c.CostNUSD != nil || c.CostSource != "unpriced" || c.UnpricedReason != "no_usage" {
		t.Fatalf("zero usage: %v %s %s", deref(c.CostNUSD), c.CostSource, c.UnpricedReason)
	}
	// A failed one costs nothing.
	c = LLMCallOut{Provider: "openai", RequestModel: "gpt-x", Operation: "chat", Status: "error", ErrorType: "rate_limit_error"}
	applyPrice(&c, pr, nil)
	if c.CostNUSD == nil || *c.CostNUSD != 0 || c.UnpricedReason != "" {
		t.Fatalf("failed with no usage: %v %s", deref(c.CostNUSD), c.UnpricedReason)
	}
	// An own price without an output rate names the missing bucket.
	c = LLMCallOut{Provider: "selfhosted", RequestModel: "acme", Status: "ok", Usage: llmUsage{Input: 5, Output: 5}}
	applyPrice(&c, pr, nil)
	if c.CostNUSD != nil || c.UnpricedReason != "no_rate" || c.MissingBucket != "output" {
		t.Fatalf("missing bucket: %+v", c)
	}
	// A discount on an approximate list price keeps saying so.
	c = LLMCallOut{Provider: "azure", ResponseModel: "gpt-x", Operation: "chat", Status: "ok", Usage: llmUsage{Input: 1_000_000}}
	applyPrice(&c, pr, nil)
	if c.CostNUSD == nil || *c.CostNUSD != 1e9 || c.CostSource != "override" || !c.CostApproximate {
		t.Fatalf("approximate override: %+v", c)
	}
}

func TestSpendZeroUsageGroup(t *testing.T) {
	cat, err := llmprice.Parse([]byte(`{"models":[{"provider":"gemini","model":"embed","operation":"embeddings","rates":{"":{"input":0.15}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	pr := &llmprice.Pricer{Catalog: cat}
	// Three embeddings with no usage reported, one of them failed: two unpriced, never $0.00 for them.
	g := llmPriceGroup{Provider: "gemini", Model: "embed", Operation: "embeddings", CostSource: "catalog", Calls: 3}
	if sp := g.spend(pr, time.Time{}, 1); sp.UnpricedCalls != 2 || sp.CostNUSD != 0 || sp.Calls != 3 {
		t.Fatalf("zero-usage group: %+v", sp)
	}
	// All failed: they cost nothing, none unpriced.
	if sp := g.spend(pr, time.Time{}, 3); sp.UnpricedCalls != 0 {
		t.Fatalf("all failed: %+v", sp)
	}
}

func TestPricerFallsBackToListWhenOverridesFail(t *testing.T) {
	s := NewService(nil, failingOverrides{})
	pr, err := s.llmPricer(t.Context(), uuid.New())
	if err != nil {
		t.Fatalf("an override store outage must not fail the read: %v", err)
	}
	if pr.Catalog == nil || len(pr.Overrides) != 0 {
		t.Fatalf("pricer = %+v", pr)
	}
}

// failingOverrides is a Catalog whose override store is down.
type failingOverrides struct{ Catalog }

func (failingOverrides) ListLlmPriceOverrides(context.Context, uuid.UUID) ([]db.LlmPriceOverride, error) {
	return nil, errors.New("postgres is down")
}

func TestPriceOverrideCacheDropsStaleFill(t *testing.T) {
	var c priceOverrideCache
	p := uuid.New()
	now := time.Now()
	// A read started before a write: it loaded the old rows, then the write invalidated the entry.
	gen := c.generation(p)
	c.invalidate(p)
	c.put(p, []llmprice.Override{{Provider: "stale"}}, now, gen)
	if _, ok := c.get(p, now); ok {
		t.Fatal("rows loaded before an invalidation were cached")
	}
	gen = c.generation(p)
	c.put(p, []llmprice.Override{{Provider: "fresh"}}, now, gen)
	if e, ok := c.get(p, now); !ok || e.list[0].Provider != "fresh" {
		t.Fatal("a fill after the invalidation was dropped")
	}
}

func TestPriceOverrideCache(t *testing.T) {
	var c priceOverrideCache
	p := uuid.New()
	now := time.Now()
	if _, ok := c.get(p, now); ok {
		t.Fatal("empty cache hit")
	}
	c.put(p, []llmprice.Override{{Provider: "openai"}}, now, c.generation(p))
	if e, ok := c.get(p, now.Add(priceOverrideTTL-time.Second)); !ok || len(e.list) != 1 {
		t.Fatal("fresh entry missed")
	}
	if _, ok := c.get(p, now.Add(priceOverrideTTL)); ok {
		t.Fatal("stale entry hit")
	}
	c.invalidate(p)
	if _, ok := c.get(p, now); ok {
		t.Fatal("invalidated entry hit")
	}
}

func TestCheckPriceOverride(t *testing.T) {
	pct := 18.0
	v, err := checkPriceOverride(LLMPriceOverrideBody{Provider: " Anthropic ", Operation: "Chat", Kind: "discount", DiscountPct: &pct, EffectiveFrom: "2026-09-01"})
	if err != nil {
		t.Fatal(err)
	}
	if v.provider != "anthropic" || v.model != "" || v.operation != "chat" || *v.discount != 18 || v.rates != nil ||
		!v.from.Time.Equal(time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("checked = %+v", v)
	}
	// Stored as matched: no provider/ prefix, chat-like operations folded to chat.
	if v, err := checkPriceOverride(LLMPriceOverrideBody{Provider: "openai", Model: "OpenAI/GPT-4o", Operation: "Responses", Kind: "discount", DiscountPct: &pct}); err != nil ||
		v.model != "gpt-4o" || v.operation != "chat" {
		t.Fatalf("normalized = %+v %v", v, err)
	}
	in := 0.5
	v, err = checkPriceOverride(LLMPriceOverrideBody{Provider: "selfhosted", Model: "Acme-7B", Kind: "price", Rates: &PriceRates{Input: &in, Units: map[string]float64{"image": 0.01}}})
	if err != nil {
		t.Fatal(err)
	}
	if v.model != "acme-7b" || string(v.rates) != `{"input":0.5,"units":{"image":0.01}}` || !v.from.Time.Equal(allHistory) {
		t.Fatalf("checked price = %+v %s", v, v.rates)
	}
}
