package llmprice

import "testing"

// Review fixes of P9 (items 1, 2, 5, 7, 9).

func TestQuoteOverrideFallsBackPerBucket(t *testing.T) {
	cat := mustParse(t)
	// gpt-test lists $2.5 input, $1.25 cache read, $10 output per 1M.
	p := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "openai", Model: "gpt-test", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}}
	q := p.Quote(Call{Provider: "openai", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000, Output: 1_000_000}})
	if !q.OK || q.NUSD != 11e9 || q.Source != SourceOverride || q.Missing != "" {
		t.Fatalf("input-only override = %+v, want $1 input + $10 list output", q)
	}
	// A custom model: no list price to fall back to, so the bucket with usage and no rate is named.
	p.Overrides = append(p.Overrides, Override{Provider: "selfhosted", Model: "acme-7b", Kind: KindPrice, Rates: Rates{Input: f64(1)}})
	q = p.Quote(Call{Provider: "selfhosted", ResponseModel: "acme-7b", Usage: Usage{Input: 10, Output: 10}})
	if q.OK || q.Source != SourceUnpriced || q.Missing != "output" || q.Reason != ReasonNoRate {
		t.Fatalf("custom model missing output = %+v", q)
	}
	q = p.Quote(Call{Provider: "nobody", ResponseModel: "x", Usage: Usage{Input: 10}})
	if q.OK || q.Reason != ReasonUnknownModel {
		t.Fatalf("unknown model = %+v", q)
	}
}

func TestQuoteOverrideOnRequestedAlias(t *testing.T) {
	p := &Pricer{Catalog: mustParse(t), Overrides: []Override{{Provider: "openai", Model: "gpt-test", Kind: KindDiscount, DiscountPct: 50}}}
	// The rollups keep only the answering model: a dated snapshot still matches an override on its alias.
	q := p.Quote(Call{Provider: "openai", ResponseModel: "gpt-test-2026-01-01", Usage: Usage{Input: 1_000_000}})
	if !q.OK || q.Source != SourceOverride || q.NUSD != 1_250_000_000 {
		t.Fatalf("override on the undated alias = %+v", q)
	}
}

func TestQuoteZeroUsage(t *testing.T) {
	p := &Pricer{Catalog: mustParse(t)}
	q := p.Quote(Call{Provider: "openai", ResponseModel: "gpt-test"})
	if q.OK || q.Reason != ReasonNoUsage {
		t.Fatalf("a successful call with no usage must be unpriced, got %+v", q)
	}
	q = p.Quote(Call{Provider: "openai", ResponseModel: "gpt-test", Failed: true})
	if !q.OK || q.NUSD != 0 || q.Source != SourceFailed {
		t.Fatalf("a failed call with no usage costs $0, got %+v", q)
	}
	if q := p.Quote(Call{Provider: "openai", ResponseModel: "image-test", Operation: "image_generation", Usage: Usage{Units: 1, UnitKind: "image"}}); !q.OK {
		t.Fatalf("units alone are usage: %+v", q)
	}
}

func TestQuoteTiersAndApproximate(t *testing.T) {
	cat := mustParse(t)
	// A discount keeps the tier: gemini-test above_200k lists $2.5 input.
	p := &Pricer{Catalog: cat, Overrides: []Override{{Provider: "gemini", Kind: KindDiscount, DiscountPct: 20}}}
	q := p.Quote(Call{Provider: "gemini", ResponseModel: "gemini-test", PricingTier: "above_200k", Usage: Usage{Input: 1_000_000}})
	if q.NUSD != 2e9 || q.Source != SourceOverride {
		t.Fatalf("discount on the tiered price = %+v", q)
	}
	// A discount on an approximate list price (azure falls back to openai's) says so.
	p.Overrides = []Override{{Provider: "azure", Kind: KindDiscount, DiscountPct: 10}}
	q = p.Quote(Call{Provider: "azure", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000}})
	if !q.OK || q.Source != SourceOverride || !q.Approximate || q.NUSD != 2_250_000_000 {
		t.Fatalf("discount on an approximate list price = %+v", q)
	}
	// An absolute price filling every bucket in use is exact, whatever the list price.
	p.Overrides = []Override{{Provider: "azure", Model: "gpt-test", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}
	q = p.Quote(Call{Provider: "azure", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000}})
	if !q.OK || q.Approximate || q.NUSD != 1e9 {
		t.Fatalf("own price = %+v", q)
	}
	// One that falls back to an approximate list bucket is approximate.
	q = p.Quote(Call{Provider: "azure", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000, Output: 1_000_000}})
	if !q.OK || !q.Approximate || q.NUSD != 11e9 {
		t.Fatalf("own price on approximate fallback = %+v", q)
	}
}

func TestFindTieBreakLatestUpdate(t *testing.T) {
	p := &Pricer{Catalog: mustParse(t), Overrides: []Override{
		{ID: "b", Provider: "openai", Kind: KindDiscount, DiscountPct: 10, UpdatedAt: day("2026-11-01")},
		{ID: "a", Provider: "openai", Kind: KindDiscount, DiscountPct: 50, UpdatedAt: day("2026-11-02")},
	}}
	if q := p.Quote(Call{Provider: "openai", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000}}); q.NUSD != 1_250_000_000 {
		t.Fatalf("the latest updated override should win, got %+v", q)
	}
}

func TestNormalizeOverrideKey(t *testing.T) {
	for _, tt := range [][3]string{{"OpenAI/GPT-4o", "Responses", "gpt-4o|chat"}, {"gpt-4o", "", "gpt-4o|"}, {"x", "Embeddings", "x|embeddings"}, {" ", "text_completion", "|chat"}} {
		m, op := NormalizeOverrideModel("openai", tt[0]), NormalizeOverrideOperation(tt[1])
		if m+"|"+op != tt[2] {
			t.Errorf("normalize(%q, %q) = %s|%s, want %s", tt[0], tt[1], m, op, tt[2])
		}
	}
}
