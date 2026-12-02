package query

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/llmprice"
)

// Review round 2 of P9 (items 3, 4, 6, 12).

type countingOverrides struct {
	Catalog
	calls atomic.Int32
	rows  []db.LlmPriceOverride
	err   error
}

func (c *countingOverrides) ListLlmPriceOverrides(context.Context, uuid.UUID) ([]db.LlmPriceOverride, error) {
	c.calls.Add(1)
	return c.rows, c.err
}

func TestPricerSkipsBadRows(t *testing.T) {
	pct := 10.0
	store := &countingOverrides{rows: []db.LlmPriceOverride{
		{ID: uuid.New(), Provider: "openai", Kind: "discount", DiscountPct: &pct},
		{ID: uuid.New(), Provider: "openai", Model: "m", Kind: "price", Rates: []byte("not json")},
	}}
	pr, err := NewService(nil, store).llmPricer(t.Context(), uuid.New())
	if err != nil {
		t.Fatal(err)
	}
	if len(pr.Overrides) != 1 || pr.Overrides[0].Provider != "openai" || !pr.Degraded {
		t.Fatalf("a bad row must be skipped, the others kept, and the read marked degraded: %+v", pr)
	}
}

func TestPricerCachesStoreErrorsBriefly(t *testing.T) {
	store := &countingOverrides{err: errors.New("postgres is down")}
	s := NewService(nil, store)
	project := uuid.New()
	for range 3 {
		pr, err := s.llmPricer(t.Context(), project)
		if err != nil || !pr.Degraded || len(pr.Overrides) != 0 {
			t.Fatalf("outage = %+v %v", pr, err)
		}
	}
	if n := store.calls.Load(); n != 1 {
		t.Fatalf("an outage is re-read on every request: %d reads", n)
	}
}

func TestApplyPriceFailedZeroUsageUnknownModel(t *testing.T) {
	c := LLMCallOut{Provider: "selfhosted", RequestModel: "down", Status: "error", ErrorType: "server_error"}
	applyPrice(&c, &llmprice.Pricer{}, nil)
	if c.CostNUSD == nil || *c.CostNUSD != 0 || c.CostSource != "failed" || c.UnpricedReason != "" {
		t.Fatalf("failed call with no usage of an unknown model = %v %s %q", deref(c.CostNUSD), c.CostSource, c.UnpricedReason)
	}
	g := llmPriceGroup{Provider: "selfhosted", Model: "down", Operation: "chat", CostSource: "catalog", Calls: 4}
	if sp := g.spend(&llmprice.Pricer{}, time.Time{}, 4); sp.CostNUSD != 0 || sp.UnpricedCalls != 0 {
		t.Fatalf("group of failed zero-usage calls = %+v", sp)
	}
}

func TestPriceOverrideCachePrunes(t *testing.T) {
	var c priceOverrideCache
	now := time.Now()
	for range 300 {
		p := uuid.New()
		c.invalidate(p)
		c.put(p, nil, now, c.generation(p))
	}
	later := now.Add(2 * priceOverrideTTL)
	c.prune(later)
	if len(c.m) != 0 || len(c.gen) != 0 {
		t.Fatalf("stale entries kept: %d cached, %d generations", len(c.m), len(c.gen))
	}
}

func TestCheckPriceOverrideKeepsPathModels(t *testing.T) {
	pct := 10.0
	v, err := checkPriceOverride(LLMPriceOverrideBody{Provider: "fireworks_ai", Model: "accounts/acme/models/x", Kind: "discount", DiscountPct: &pct})
	if err != nil || v.model != "accounts/acme/models/x" {
		t.Fatalf("path model = %q %v", v.model, err)
	}
}
