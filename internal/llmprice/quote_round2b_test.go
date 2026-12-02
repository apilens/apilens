package llmprice

import "testing"

func TestOverrideModelPrefixes(t *testing.T) {
	for _, tt := range []struct{ provider, model, want string }{
		{"openai", "OpenAI/GPT-4o", "gpt-4o"},
		{"fireworks_ai", "accounts/acme/models/x", "accounts/acme/models/x"},
		{"fireworks_ai", "accounts/fireworks/models/x", "accounts/fireworks/models/x"},
		{"openrouter", "anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-4.5"},
	} {
		if got := NormalizeOverrideModel(tt.provider, tt.model); got != tt.want {
			t.Errorf("NormalizeOverrideModel(%s, %s) = %s, want %s", tt.provider, tt.model, got, tt.want)
		}
	}
	p := &Pricer{Overrides: []Override{
		{Provider: "fireworks_ai", Model: "accounts/acme/models/x", Kind: KindPrice, Rates: Rates{Input: f64(1)}},
		{Provider: "fireworks_ai", Model: "accounts/fireworks/models/x", Kind: KindPrice, Rates: Rates{Input: f64(2)}},
	}}
	for model, want := range map[string]uint64{"accounts/acme/models/x": 1e9, "accounts/fireworks/models/x": 2e9} {
		if q := p.Quote(Call{Provider: "fireworks_ai", ResponseModel: model, Usage: Usage{Input: 1_000_000}}); q.NUSD != want {
			t.Errorf("%s = %+v, want %d", model, q, want)
		}
	}
	// A call reporting the provider prefix still matches the stored name.
	p.Overrides = []Override{{Provider: "openai", Model: "gpt-4o", Kind: KindPrice, Rates: Rates{Input: f64(1)}}}
	if q := p.Quote(Call{Provider: "openai", ResponseModel: "openai/gpt-4o", Usage: Usage{Input: 1_000_000}}); q.NUSD != 1e9 {
		t.Errorf("openai/gpt-4o = %+v", q)
	}
}

func TestFailedZeroUsageIsFreeBeforeLookup(t *testing.T) {
	p := &Pricer{Catalog: mustParse(t)}
	q := p.Quote(Call{Provider: "selfhosted", ResponseModel: "down", Failed: true})
	if !q.OK || q.NUSD != 0 || q.Source != SourceFailed || q.Reason != "" {
		t.Fatalf("a failed call with no usage of an unknown model = %+v, want $0", q)
	}
}
