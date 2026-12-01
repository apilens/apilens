package llmprice

import "testing"

const testCatalog = `{"source":"test","generated":"2026-12-01","models":[
 {"provider":"anthropic","model":"claude-test","operation":"chat",
  "rates":{"":{"input":3,"cache_read":0.3,"cache_write_5m":3.75,"cache_write_1h":6,"output":15,"units":{"web_search_call":0.01}},
           "batch":{"input":1.5,"output":7.5}}},
 {"provider":"gemini","model":"gemini-test","operation":"chat",
  "rates":{"":{"input":1.25,"output":10}},
  "tiers":[{"name":"above_200k","min_input_tokens":200000,"rates":{"":{"input":2.5,"output":15}}}]},
 {"provider":"openai","model":"gpt-test","operation":"chat","rates":{"":{"input":2.5,"cache_read":1.25,"output":10}}},
 {"provider":"bedrock","model":"anthropic.claude-test","operation":"chat","rates":{"":{"input":3,"output":15}}},
 {"provider":"openai","model":"ft:gpt-test-mini","operation":"chat","rates":{"":{"input":0.3,"output":1.2}}},
 {"provider":"openai","model":"embed-test","operation":"embeddings","rates":{"":{"input":0.02}}},
 {"provider":"openai","model":"image-test","operation":"image_generation","rates":{"":{"units":{"image":0.04}}}}
]}`

func mustParse(t *testing.T) *Catalog {
	t.Helper()
	c, err := Parse([]byte(testCatalog))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func cost(t *testing.T, c *Catalog, provider, model, op string, u Usage, tier, service string) (uint64, bool) {
	t.Helper()
	m, ok := c.Lookup(provider, model, op)
	if !ok {
		return 0, false
	}
	return m.Model.Cost(u, tier, service)
}

func TestCost(t *testing.T) {
	c := mustParse(t)
	tests := []struct {
		name                string
		provider, model, op string
		u                   Usage
		tier, service       string
		want                uint64
		priced              bool
	}{
		// 1000 in × $3/M + 500 out × $15/M = $0.003 + $0.0075 = $0.0105.
		{"plain", "anthropic", "claude-test", "chat", Usage{Input: 1000, Output: 500}, "", "", 10_500_000, true},
		// Cache read 0.3, 5m write 3.75, 1h write 6 per M.
		{"cache buckets", "anthropic", "claude-test", "chat",
			Usage{CacheRead: 1_000_000, CacheWrite5m: 1_000_000, CacheWrite1h: 1_000_000}, "", "", 10_050_000_000, true},
		// Reasoning without its own price bills as output.
		{"reasoning as output", "openai", "gpt-test", "chat", Usage{Reasoning: 1_000_000}, "", "", 10_000_000_000, true},
		// Batch sheet halves the price; its missing cache read falls back to the batch input.
		{"batch", "anthropic", "claude-test", "chat", Usage{Input: 1_000_000, CacheRead: 1_000_000}, "", "batch", 3_000_000_000, true},
		// An unknown service tier uses the standard sheet.
		{"unknown service tier", "openai", "gpt-test", "chat", Usage{Input: 1_000_000}, "", "turbo", 2_500_000_000, true},
		{"context tier", "gemini", "gemini-test", "chat", Usage{Input: 1_000_000}, "above_200k", "", 2_500_000_000, true},
		// Web search per call, from the standard sheet even on batch.
		{"units", "anthropic", "claude-test", "chat", Usage{Units: 3, UnitKind: "web_search_call"}, "", "batch", 30_000_000, true},
		{"images", "openai", "image-test", "image_generation", Usage{Units: 2, UnitKind: "image"}, "", "", 80_000_000, true},
		{"embeddings", "openai", "embed-test", "embeddings", Usage{Input: 1_000_000}, "", "", 20_000_000, true},
		// A bucket in use with no price anywhere: unpriced, never partial.
		{"unpriced bucket", "openai", "embed-test", "embeddings", Usage{Input: 10, Output: 10}, "", "", 0, false},
		{"unpriced unit kind", "openai", "gpt-test", "chat", Usage{Units: 1, UnitKind: "second"}, "", "", 0, false},
		{"unknown model", "openai", "nope", "chat", Usage{Input: 1}, "", "", 0, false},
		{"zero usage", "openai", "gpt-test", "chat", Usage{}, "", "", 0, true},
		// Past uint64 nano-USD: unpriced rather than a wrapped number.
		{"overflow", "openai", "image-test", "image_generation", Usage{Units: 1e12, UnitKind: "image"}, "", "", 0, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := cost(t, c, tt.provider, tt.model, tt.op, tt.u, tt.tier, tt.service)
			if ok != tt.priced || got != tt.want {
				t.Fatalf("cost = %d, %v; want %d, %v", got, ok, tt.want, tt.priced)
			}
		})
	}
}

func TestLookup(t *testing.T) {
	c := mustParse(t)
	tests := []struct {
		provider, model, op string
		wantModel           string
		exact, found        bool
	}{
		{"openai", "gpt-test", "chat", "gpt-test", true, true},
		{"OpenAI", " GPT-Test ", "", "gpt-test", true, true},
		// Responses and text completions share the chat price.
		{"openai", "gpt-test", "responses", "gpt-test", true, true},
		// A gateway or Azure with no entry of its own falls back to the first party, approximately.
		{"openrouter", "openai/gpt-test", "chat", "gpt-test", false, true},
		{"azure", "gpt-test", "chat", "gpt-test", false, true},
		// A fine-tune prices as its base fine-tune entry.
		{"openai", "ft:gpt-test-mini:acme:support:abc123", "chat", "ft:gpt-test-mini", true, true},
		// A Bedrock cross-region profile prices as its model.
		{"bedrock", "us.anthropic.claude-test", "chat", "anthropic.claude-test", true, true},
		// A dated snapshot the catalog lacks prices as its alias, approximately.
		{"openai", "gpt-test-20991231", "chat", "gpt-test", false, true},
		{"openai", "gpt-test-2099-12-31", "chat", "gpt-test", false, true},
		{"openai", "gpt-test-2099", "chat", "", false, false},
		// Embedding prices are not chat prices.
		{"openai", "gpt-test", "embeddings", "", false, false},
		{"openai", "", "chat", "", false, false},
	}
	for _, tt := range tests {
		m, ok := c.Lookup(tt.provider, tt.model, tt.op)
		if ok != tt.found {
			t.Fatalf("Lookup(%q, %q, %q) found = %v, want %v", tt.provider, tt.model, tt.op, ok, tt.found)
		}
		if !ok {
			continue
		}
		if m.Model.Model != tt.wantModel || m.Exact != tt.exact {
			t.Fatalf("Lookup(%q, %q) = %s exact=%v, want %s exact=%v", tt.provider, tt.model, m.Model.Model, m.Exact, tt.wantModel, tt.exact)
		}
	}
}

func TestPricingTier(t *testing.T) {
	c := mustParse(t)
	if got := c.PricingTier("gemini", "gemini-test", "chat", 200_000); got != "" {
		t.Fatalf("at the threshold = %q, want base", got)
	}
	if got := c.PricingTier("gemini", "gemini-test", "chat", 200_001); got != "above_200k" {
		t.Fatalf("above the threshold = %q, want above_200k", got)
	}
	if got := c.PricingTier("openai", "unknown", "chat", 1_000_000); got != "" {
		t.Fatalf("unknown model = %q, want base", got)
	}
}

// The embedded catalog loads and prices the models the SDK fixtures use.
func TestDefaultCatalog(t *testing.T) {
	c, err := Default()
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Models) < 500 {
		t.Fatalf("embedded catalog has %d models; regenerate it with ./internal/llmprice/sync", len(c.Models))
	}
	for _, m := range []struct{ provider, model string }{
		{"openai", "gpt-4o"}, {"anthropic", "claude-sonnet-4-5"}, {"gemini", "gemini-2.5-pro"},
	} {
		match, ok := c.Lookup(m.provider, m.model, "chat")
		if !ok || !match.Exact {
			t.Fatalf("%s/%s not in the embedded catalog", m.provider, m.model)
		}
		if _, ok := match.Model.Cost(Usage{Input: 1000, Output: 1000}, "", ""); !ok {
			t.Fatalf("%s/%s has no input or output price", m.provider, m.model)
		}
	}
}
