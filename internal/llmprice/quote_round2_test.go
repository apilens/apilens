package llmprice

import (
	"testing"
	"time"
)

// Review round 2 of P9 (items 1, 2, 3, 4, 5, 9, 10).

// claude-test lists $3 input, $0.30 cache read, $3.75 cache write 5m, $6 cache write 1h, $15 output.
func TestOwnPriceUnsetBucketsTakeTheirListRate(t *testing.T) {
	cat := mustParse(t)
	call := func(rates Rates, u Usage) Quoted {
		p := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "anthropic", Model: "claude-test", Kind: KindPrice, Rates: rates}}}
		return p.Quote(Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: u})
	}
	// {Input: 1}: cache reads bill at their list rate ($0.30), not at the override's input rate.
	q := call(Rates{Input: f64(1)}, Usage{Input: 1_000_000, CacheRead: 1_000_000})
	if !q.OK || q.NUSD != 1_300_000_000 {
		t.Fatalf("{Input:1} + cache read = %+v, want $1 + $0.30", q)
	}
	// {Input, Output}: cache reads and 5-minute writes at list.
	q = call(Rates{Input: f64(1), Output: f64(2)}, Usage{CacheRead: 1_000_000, CacheWrite5m: 1_000_000})
	if !q.OK || q.NUSD != 4_050_000_000 {
		t.Fatalf("{Input, Output} + cache = %+v, want $0.30 + $3.75", q)
	}
	// Monotonic: adding output prices only the output.
	a := call(Rates{Input: f64(1)}, Usage{Input: 1_000_000, CacheRead: 1_000_000})
	b := call(Rates{Input: f64(1)}, Usage{Input: 1_000_000, CacheRead: 1_000_000, Output: 1_000_000})
	if b.NUSD-a.NUSD != 15e9 {
		t.Fatalf("adding 1M output changed the cost by %d, want exactly the list output $15", b.NUSD-a.NUSD)
	}
	// A model the catalog does not know inherits inside the override (cache read bills as its input).
	p := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "selfhosted", Model: "m", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}}
	if q := p.Quote(Call{Provider: "selfhosted", ResponseModel: "m", Usage: Usage{CacheRead: 1_000_000}}); !q.OK || q.NUSD != 1e9 {
		t.Fatalf("unlisted model inherits inside the override: %+v", q)
	}
}

func TestOverrideMatchRank(t *testing.T) {
	cat, err := Parse([]byte(`{"models":[{"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":2}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	p := &Pricer{Catalog: cat, Overrides: []Override{
		{ID: "exact", Provider: "openai", Model: "gpt-x-2024-05-13", Kind: KindDiscount, DiscountPct: 10, UpdatedAt: day("2026-01-01")},
		{ID: "alias", Provider: "openai", Model: "gpt-x", Kind: KindDiscount, DiscountPct: 50, UpdatedAt: day("2026-11-01")},
	}}
	q := p.Quote(Call{Provider: "openai", ResponseModel: "gpt-x-2024-05-13", Usage: Usage{Input: 1_000_000}})
	if q.NUSD != 1_800_000_000 {
		t.Fatalf("an exact dated override must beat a newer alias override: %+v", q)
	}
}

func TestOverridesMatchTheAnsweringModel(t *testing.T) {
	p := &Pricer{Catalog: mustParse(t), Overrides: []Override{{Provider: "openai", Model: "gpt-requested", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}}
	// Answered by another model: the override on the model asked for does not apply.
	q := p.Quote(Call{Provider: "openai", RequestModel: "gpt-requested", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000}})
	if q.Source != SourceCatalog || q.NUSD != 2_500_000_000 {
		t.Fatalf("override on the requested model = %+v, want gpt-test's list price", q)
	}
	// No answering model reported: the requested one is the answering one.
	q = p.Quote(Call{Provider: "openai", RequestModel: "gpt-requested", Usage: Usage{Input: 1_000_000}})
	if q.Source != SourceOverride {
		t.Fatalf("no response model = %+v", q)
	}
}

func TestAliasOverrideAndCatalogSnapshots(t *testing.T) {
	cat, err := Parse([]byte(`{"models":[
	 {"provider":"openai","model":"gpt-x","operation":"chat","rates":{"":{"input":2}}},
	 {"provider":"openai","model":"gpt-x-2024-05-13","operation":"chat","rates":{"":{"input":5}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	price := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "openai", Model: "gpt-x", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}}
	// The snapshot has its own catalog price: an absolute override on the alias does not take it over.
	if q := price.Quote(Call{Provider: "openai", ResponseModel: "gpt-x-2024-05-13", Usage: Usage{Input: 1_000_000}}); q.Source != SourceCatalog || q.NUSD != 5e9 {
		t.Fatalf("listed snapshot under an alias price = %+v, want its own $5", q)
	}
	// A snapshot the catalog lacks takes the alias's price.
	if q := price.Quote(Call{Provider: "openai", ResponseModel: "gpt-x-2025-01-01", Usage: Usage{Input: 1_000_000}}); q.Source != SourceOverride || q.NUSD != 1e9 {
		t.Fatalf("unlisted snapshot = %+v", q)
	}
	// A discount on the alias covers every snapshot, listed or not, off each one's own list price.
	disc := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "openai", Model: "gpt-x", Kind: KindDiscount, DiscountPct: 50}}}
	if q := disc.Quote(Call{Provider: "openai", ResponseModel: "gpt-x-2024-05-13", Usage: Usage{Input: 1_000_000}}); q.Source != SourceOverride || q.NUSD != 2_500_000_000 {
		t.Fatalf("discount on the alias for a listed snapshot = %+v", q)
	}
}

func TestMissingTierSheet(t *testing.T) {
	cat, err := Parse([]byte(`{"models":[{"provider":"x","model":"m","operation":"chat","rates":{"batch":{"input":1}}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	q := (&Pricer{Catalog: cat}).Quote(Call{Provider: "x", ResponseModel: "m", Usage: Usage{Input: 1}, At: time.Time{}})
	if q.OK || q.Reason != ReasonNoRate || q.Missing != "tier:base/standard" {
		t.Fatalf("no standard sheet = %+v", q)
	}
}
