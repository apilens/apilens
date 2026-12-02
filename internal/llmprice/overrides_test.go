package llmprice

import (
	"testing"
	"time"
)

func f64(v float64) *float64 { return &v }

func day(s string) time.Time {
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		panic(err)
	}
	return t
}

func TestPricerOverrides(t *testing.T) {
	cat := mustParse(t)
	// 1M input + 1M output on claude-test: $3 + $15 = $18 list.
	million := Usage{Input: 1_000_000, Output: 1_000_000}
	at := day("2026-10-01").Add(12 * time.Hour)
	tests := []struct {
		name      string
		overrides []Override
		call      Call
		want      uint64
		source    Source
		ok        bool
	}{
		{name: "no override is the list price", call: Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want: 18e9, source: SourceCatalog, ok: true},
		{name: "percent off one model",
			overrides: []Override{{Provider: "anthropic", Model: "claude-test", Kind: KindDiscount, DiscountPct: 18}},
			call:      Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want:      14_760_000_000, source: SourceOverride, ok: true},
		{name: "provider-wide percent",
			overrides: []Override{{Provider: "Anthropic", Kind: KindDiscount, DiscountPct: 50}},
			call:      Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want:      9e9, source: SourceOverride, ok: true},
		{name: "100 percent is free, not unpriced",
			overrides: []Override{{Provider: "anthropic", Kind: KindDiscount, DiscountPct: 100}},
			call:      Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want:      0, source: SourceOverride, ok: true},
		{name: "discount on an unpriced model stays unpriced",
			overrides: []Override{{Provider: "selfhosted", Kind: KindDiscount, DiscountPct: 10}},
			call:      Call{Provider: "selfhosted", ResponseModel: "acme-7b", Usage: million, At: at},
			source:    SourceUnpriced},
		{name: "absolute price for a self-hosted model",
			overrides: []Override{{Provider: "selfhosted", Model: "acme-7b", Kind: KindPrice, Rates: Rates{Input: f64(0.5), Output: f64(1)}}},
			call:      Call{Provider: "selfhosted", ResponseModel: "acme-7b", Usage: million, At: at},
			want:      1_500_000_000, source: SourceOverride, ok: true},
		{name: "absolute buckets fall back: cache read as input, reasoning as output",
			overrides: []Override{{Provider: "selfhosted", Model: "acme-7b", Kind: KindPrice, Rates: Rates{Input: f64(2), Output: f64(4)}}},
			call:      Call{Provider: "selfhosted", ResponseModel: "acme-7b", Usage: Usage{CacheRead: 500_000, Reasoning: 250_000}, At: at},
			want:      2e9, source: SourceOverride, ok: true},
		{name: "absolute bucket with no price and no fallback is unpriced",
			overrides: []Override{{Provider: "selfhosted", Model: "acme-7b", Kind: KindPrice, Rates: Rates{Input: f64(2)}}},
			call:      Call{Provider: "selfhosted", ResponseModel: "acme-7b", Usage: Usage{Output: 10}, At: at},
			source:    SourceUnpriced},
		{name: "absolute price replaces the list price and its tiers",
			overrides: []Override{{Provider: "gemini", Model: "gemini-test", Kind: KindPrice, Rates: Rates{Input: f64(1), Output: f64(1)}}},
			call:      Call{Provider: "gemini", ResponseModel: "gemini-test", PricingTier: "above_200k", Usage: million, At: at},
			want:      2e9, source: SourceOverride, ok: true},
		{name: "matches the requested model when the answer is a dated snapshot",
			overrides: []Override{{Provider: "openai", Model: "gpt-test", Kind: KindDiscount, DiscountPct: 10}},
			call:      Call{Provider: "openai", RequestModel: "gpt-test", ResponseModel: "gpt-test-2026-01-01", Usage: Usage{Input: 1_000_000}, At: at},
			want:      2_250_000_000, source: SourceOverride, ok: true},
		{name: "other provider is untouched",
			overrides: []Override{{Provider: "openai", Kind: KindDiscount, DiscountPct: 50}},
			call:      Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want:      18e9, source: SourceCatalog, ok: true},
		{name: "operation-specific override skips other operations",
			overrides: []Override{{Provider: "openai", Operation: "embeddings", Kind: KindDiscount, DiscountPct: 50}},
			call:      Call{Provider: "openai", ResponseModel: "gpt-test", Operation: "chat", Usage: Usage{Input: 1_000_000}, At: at},
			want:      2_500_000_000, source: SourceCatalog, ok: true},
		{name: "chat-like operations fold onto chat",
			overrides: []Override{{Provider: "openai", Operation: "chat", Kind: KindDiscount, DiscountPct: 50}},
			call:      Call{Provider: "openai", ResponseModel: "gpt-test", Operation: "responses", Usage: Usage{Input: 1_000_000}, At: at},
			want:      1_250_000_000, source: SourceOverride, ok: true},
		{name: "model-specific beats provider-wide",
			overrides: []Override{
				{ID: "a", Provider: "anthropic", Kind: KindDiscount, DiscountPct: 50, EffectiveFrom: day("2026-09-01")},
				{ID: "b", Provider: "anthropic", Model: "claude-test", Kind: KindDiscount, DiscountPct: 10},
			},
			call: Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want: 16_200_000_000, source: SourceOverride, ok: true},
		{name: "operation-specific beats any",
			overrides: []Override{
				{ID: "a", Provider: "openai", Kind: KindDiscount, DiscountPct: 50},
				{ID: "b", Provider: "openai", Operation: "chat", Kind: KindDiscount, DiscountPct: 20},
			},
			call: Call{Provider: "openai", ResponseModel: "gpt-test", Usage: Usage{Input: 1_000_000}, At: at},
			want: 2e9, source: SourceOverride, ok: true},
		{name: "latest effective_from in effect wins",
			overrides: []Override{
				{ID: "a", Provider: "anthropic", Kind: KindDiscount, DiscountPct: 10, EffectiveFrom: day("2026-01-01")},
				{ID: "b", Provider: "anthropic", Kind: KindDiscount, DiscountPct: 50, EffectiveFrom: day("2026-09-01")},
				{ID: "c", Provider: "anthropic", Kind: KindDiscount, DiscountPct: 90, EffectiveFrom: day("2026-11-01")},
			},
			call: Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: million, At: at},
			want: 9e9, source: SourceOverride, ok: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := &Pricer{Catalog: cat, Overrides: tt.overrides}
			got, source, ok := p.Price(tt.call)
			if got != tt.want || source != tt.source || ok != tt.ok {
				t.Fatalf("Price = %d, %s, %v; want %d, %s, %v", got, source, ok, tt.want, tt.source, tt.ok)
			}
		})
	}
}

func TestPricerEffectiveFromBoundary(t *testing.T) {
	p := &Pricer{Catalog: mustParse(t), Overrides: []Override{
		{Provider: "anthropic", Kind: KindDiscount, DiscountPct: 50, EffectiveFrom: day("2026-09-01")},
	}}
	call := Call{Provider: "anthropic", ResponseModel: "claude-test", Usage: Usage{Input: 1_000_000}}
	for _, tt := range []struct {
		at     time.Time
		want   uint64
		source Source
	}{
		{day("2026-09-01").Add(-time.Millisecond), 3e9, SourceCatalog},
		{day("2026-09-01"), 1_500_000_000, SourceOverride},
		{day("2026-09-02"), 1_500_000_000, SourceOverride},
	} {
		call.At = tt.at
		got, source, _ := p.Price(call)
		if got != tt.want || source != tt.source {
			t.Errorf("at %s: %d %s, want %d %s", tt.at, got, source, tt.want, tt.source)
		}
	}
}

func TestPricerWithoutCatalog(t *testing.T) {
	var nilPricer *Pricer
	if _, src, ok := nilPricer.Price(Call{Provider: "openai", ResponseModel: "gpt-test"}); ok || src != SourceUnpriced {
		t.Fatal("a nil pricer prices nothing")
	}
	p := &Pricer{Overrides: []Override{{Provider: "x", Model: "m", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}}
	if got, src, ok := p.Price(Call{Provider: "x", ResponseModel: "m", Usage: Usage{Input: 1000}}); !ok || src != SourceOverride || got != 1_000_000 {
		t.Fatalf("price override without a catalog = %d %s %v", got, src, ok)
	}
	if _, src, ok := p.Price(Call{Provider: "openai", ResponseModel: "gpt-test", Usage: Usage{Input: 1}}); ok || src != SourceUnpriced {
		t.Fatal("no catalog means no list price")
	}
}

func TestDiscountRounding(t *testing.T) {
	for _, tt := range []struct {
		nusd uint64
		pct  float64
		want uint64
	}{
		{1000, 18, 820}, {3, 50, 2}, {1, 50, 1}, {0, 10, 0}, {1000, 0, 1000}, {1000, 100, 0}, {1000, 150, 0}, {1000, -5, 1000},
	} {
		if got := Discount(tt.nusd, tt.pct); got != tt.want {
			t.Errorf("Discount(%d, %v) = %d, want %d", tt.nusd, tt.pct, got, tt.want)
		}
	}
}

func TestBoundaries(t *testing.T) {
	p := &Pricer{Overrides: []Override{
		{EffectiveFrom: day("2026-11-01")}, {}, {EffectiveFrom: day("2026-09-01")}, {EffectiveFrom: day("2026-11-01")},
	}}
	got := p.Boundaries()
	if len(got) != 2 || !got[0].Equal(day("2026-09-01")) || !got[1].Equal(day("2026-11-01")) {
		t.Fatalf("Boundaries = %v", got)
	}
}

func TestSearch(t *testing.T) {
	c := mustParse(t)
	got := c.Search("gpt test", "", 0)
	if len(got) != 2 || got[0].Model != "ft:gpt-test-mini" || got[1].Model != "gpt-test" {
		t.Fatalf("Search gpt test = %+v", got)
	}
	if got := c.Search("", "openai", 2); len(got) != 2 {
		t.Fatalf("limit not applied: %d", len(got))
	}
	if got := c.Search("CLAUDE", "", 0); len(got) != 2 {
		t.Fatalf("case-insensitive search found %d", len(got))
	}
}
