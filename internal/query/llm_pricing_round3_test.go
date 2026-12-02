package query

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmprice"
)

// Review round 3 of P9 (items 3, 4, 5).

func TestFailedZeroUsageNeedsAProviderAnswer(t *testing.T) {
	pr := &llmprice.Pricer{}
	for errType, wantFree := range map[string]bool{"server_error": true, "http_502": true, "APITimeoutError": false, "AbortError": false, "": false} {
		c := LLMCallOut{Provider: "selfhosted", RequestModel: "down", Status: "error", ErrorType: errType}
		applyPrice(&c, pr, nil)
		if wantFree && (c.CostNUSD == nil || *c.CostNUSD != 0 || c.CostSource != "failed") {
			t.Errorf("%q: provider answered with an error, want $0 failed, got %v %s", errType, deref(c.CostNUSD), c.CostSource)
		}
		if !wantFree && (c.CostNUSD != nil || c.UnpricedReason != "no_usage") {
			t.Errorf("%q: client-side failure may still be billed, want unpriced no_usage, got %v %s %s", errType, deref(c.CostNUSD), c.CostSource, c.UnpricedReason)
		}
	}
}

func TestCallAndGroupPriceAlike(t *testing.T) {
	cat, err := llmprice.Parse([]byte(`{"models":[
	 {"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":10}}},
	 {"provider":"openai","model":"gpt-y","operation":"chat","rates":{"":{"input":1}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	pr := &llmprice.Pricer{Catalog: cat}
	for _, c := range []LLMCallOut{
		{Provider: "openai", RequestModel: "gpt-x", ResponseModel: "gpt-y-2099-01-01", Operation: "chat", Status: "ok", Usage: llmUsage{Input: 1_000_000}},
		{Provider: "azure", RequestModel: "my-prod-deployment", ResponseModel: "gpt-y", Operation: "chat", Status: "ok", Usage: llmUsage{Input: 1_000_000}},
	} {
		one, _ := priceCall(pr, c, nil)
		// The rollup and raw groups carry the answering model only (the materialized model column).
		g := llmPriceGroup{Provider: c.Provider, Model: c.ResponseModel, Operation: c.Operation, CostSource: "catalog", Calls: 1, Usage: c.Usage}
		if sp := g.spend(pr, time.Time{}, 0); one == nil || sp.CostNUSD != *one {
			t.Errorf("%s/%s: call %v, group %d", c.Provider, c.RequestModel, deref(one), sp.CostNUSD)
		}
	}
}

func TestPriceOverrideCacheGenerationsNeverRepeat(t *testing.T) {
	var c priceOverrideCache
	p := uuid.New()
	now := time.Now()
	c.invalidate(p)
	stale := c.generation(p) // a read starts
	c.prune(now.Add(2 * priceOverrideTTL))
	c.invalidate(p) // a write lands after the prune
	c.put(p, []llmprice.Override{{Provider: "stale"}}, now, stale)
	if _, ok := c.get(p, now); ok {
		t.Fatal("rows read before a write were cached: the generation repeated after a prune")
	}
}
