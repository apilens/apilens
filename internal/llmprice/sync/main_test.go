package main

import "testing"

const sample = `{
 "sample_spec": {"litellm_provider": "", "mode": "chat"},
 "claude-x": {"litellm_provider": "anthropic", "mode": "chat",
   "input_cost_per_token": 3e-06, "output_cost_per_token": 1.5e-05,
   "cache_read_input_token_cost": 3e-07, "cache_creation_input_token_cost": 3.75e-06,
   "cache_creation_input_token_cost_above_1hr": 6e-06,
   "input_cost_per_token_batches": 1.5e-06, "input_cost_per_token_ultrafast": 9e-06,
   "search_context_cost_per_query": {"search_context_size_medium": 0.01}},
 "gemini/gem-x": {"litellm_provider": "gemini", "mode": "chat",
   "input_cost_per_token": 1.25e-06, "input_cost_per_token_above_200k_tokens": 2.5e-06,
   "input_cost_per_token_above_200k_tokens_priority": 4.5e-06},
 "bedrock/us-east-1/anthropic.claude-x": {"litellm_provider": "bedrock", "mode": "chat", "input_cost_per_token": 1e-06},
 "fal_ai/thing": {"litellm_provider": "fal_ai", "mode": "image_generation", "output_cost_per_image": 0.1},
 "dall-x": {"litellm_provider": "openai", "mode": "image_generation", "output_cost_per_image": 0.04},
 "no-price": {"litellm_provider": "openai", "mode": "chat"},
 "openai/dall-x": {"litellm_provider": "openai", "mode": "image_generation", "output_cost_per_image": 9.99},
 "veo-x": {"litellm_provider": "gemini", "mode": "chat", "input_cost_per_second": 0.001, "output_cost_per_second": 0.5}
}`

func TestConvert(t *testing.T) {
	cat, err := convert([]byte(sample), "litellm@test", "2026-12-01")
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]int{}
	for i, m := range cat.Models {
		byName[m.Provider+"/"+m.Model] = i
	}
	if len(cat.Models) != 4 {
		t.Fatalf("models = %v; want claude-x, gem-x, dall-x, veo-x (regional bedrock, unknown providers and unpriced skipped)", byName)
	}
	veo := cat.Models[byName["gemini/veo-x"]].Rates[""].Units
	if veo["second"] != 0.001 || veo["output_second"] != 0.5 {
		t.Fatalf("per-second prices = %v; output must not overwrite input", veo)
	}
	claude := cat.Models[byName["anthropic/claude-x"]]
	std := claude.Rates[""]
	if *std.Input != 3 || *std.Output != 15 || *std.CacheRead != 0.3 || *std.CacheWrite5m != 3.75 || *std.CacheWrite1h != 6 {
		t.Fatalf("anthropic standard sheet = %+v", std)
	}
	if std.Units["web_search_call"] != 0.01 {
		t.Fatalf("web search price = %v", std.Units)
	}
	if b := claude.Rates["batch"]; b.Input == nil || *b.Input != 1.5 {
		t.Fatalf("batch sheet = %+v", b)
	}
	if len(claude.Rates) != 2 {
		t.Fatalf("sheets = %v; the ultrafast suffix must be skipped", claude.Rates)
	}
	gem := cat.Models[byName["gemini/gem-x"]]
	if len(gem.Tiers) != 1 || gem.Tiers[0].Name != "above_200k" || gem.Tiers[0].MinInputTokens != 200_000 {
		t.Fatalf("gemini tiers = %+v", gem.Tiers)
	}
	if p := gem.Tiers[0].Rates["priority"].Input; p == nil || *p != 4.5 {
		t.Fatalf("gemini above_200k priority = %+v", gem.Tiers[0].Rates)
	}
	dall := cat.Models[byName["openai/dall-x"]]
	// "dall-x" and "openai/dall-x" reduce to the same name: the unprefixed one wins, every run.
	if dall.Operation != "image_generation" || dall.Rates[""].Units["image"] != 0.04 {
		t.Fatalf("image model = %+v", dall)
	}
}
