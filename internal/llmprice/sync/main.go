// Command sync converts LiteLLM's model price map
// (model_prices_and_context_window.json, MIT) into the APILens catalog
// (internal/llmprice/catalog.json). Refresh prices with a dated PR:
//
//	gh api -H "Accept: application/vnd.github.raw" \
//	  repos/BerriAI/litellm/contents/model_prices_and_context_window.json > /tmp/litellm.json
//	go run ./internal/llmprice/sync -in /tmp/litellm.json -source litellm@<commit> \
//	  -out internal/llmprice/catalog.json -diff /tmp/llmprice-diff.md
//
// -diff writes a Markdown summary of what changed against the previous
// catalog (-prev, by default the -out file as it was before this run):
// repriced buckets, added and removed models. Paste it as the PR
// description ("-" prints it).
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/apilens/apilens/internal/llmprice"
)

// providers maps LiteLLM's litellm_provider to the provider id the SDKs send.
var providers = map[string]string{
	"openai": "openai", "text-completion-openai": "openai", "azure": "azure", "anthropic": "anthropic",
	"gemini": "gemini", "bedrock": "bedrock", "bedrock_converse": "bedrock", "mistral": "mistral",
	"xai": "xai", "groq": "groq", "deepseek": "deepseek", "together_ai": "together_ai",
	"fireworks_ai": "fireworks_ai", "cohere": "cohere", "cohere_chat": "cohere", "perplexity": "perplexity",
	"openrouter": "openrouter", "cerebras": "cerebras", "deepinfra": "deepinfra",
}

// LiteLLM's model keys carry a routing prefix ("azure/gpt-4o"); the
// provider's API returns the name without it.
var routePrefixes = []string{
	"azure/", "bedrock/", "bedrock_converse/", "gemini/", "mistral/", "xai/", "groq/", "deepseek/",
	"together_ai/", "fireworks_ai/", "cohere/", "cohere_chat/", "perplexity/", "openrouter/",
	"cerebras/", "deepinfra/", "anthropic/", "openai/",
}

var modes = map[string]string{
	"chat": "chat", "completion": "text_completion", "responses": "chat", "embedding": "embeddings",
	"image_generation": "image_generation", "audio_transcription": "audio_transcription",
	"audio_speech": "audio_speech", "rerank": "rerank", "moderation": "moderation",
}

// tokenFields are the per-token price families, longest first so
// "cache_creation_input_token_cost_above_1hr" wins over its prefix.
var tokenFields = []struct{ name, bucket string }{
	{"cache_creation_input_token_cost_above_1hr", "cache_write_1h"},
	{"cache_creation_input_token_cost", "cache_write_5m"},
	{"output_cost_per_reasoning_token", "reasoning"},
	{"cache_read_input_token_cost", "cache_read"},
	{"input_cost_per_audio_token", "audio_in"},
	{"output_cost_per_audio_token", "audio_out"},
	{"input_cost_per_image_token", "image_in"},
	{"output_cost_per_token", "output"},
	{"input_cost_per_token", "input"},
}

var unitFields = map[string]string{
	"output_cost_per_image": "image", "input_cost_per_second": "second",
	"input_cost_per_character": "character", "input_cost_per_query": "query",
	"output_cost_per_second": "output_second",
}

// suffixRE is what may follow a price family: a context tier, then a
// service tier. Anything else (_above_12hr, _ultrafast, ...) is skipped.
var suffixRE = regexp.MustCompile(`^(?:_above_(\d+)k_tokens)?(?:_(batches|flex|priority))?$`)

func main() {
	in := flag.String("in", "", "LiteLLM model_prices_and_context_window.json")
	out := flag.String("out", "internal/llmprice/catalog.json", "catalog to write")
	source := flag.String("source", "litellm", "source label, e.g. litellm@<commit>")
	prev := flag.String("prev", "", "previous catalog to diff against (default: -out before it is overwritten)")
	diff := flag.String("diff", "", "write a Markdown summary of the changes here, for the PR description (- for stdout)")
	flag.Parse()
	if *in == "" {
		fmt.Fprintln(os.Stderr, "sync: -in is required")
		os.Exit(2)
	}
	cat, _, err := run(syncOptions{
		in: *in, out: *out, source: *source, prev: *prev, diff: *diff,
		date: time.Now().UTC().Format("2006-01-02"),
	})
	if err != nil {
		fail(err)
	}
	fmt.Fprintf(os.Stderr, "sync: %d models from %s\n", len(cat.Models), *source)
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "sync:", err)
	os.Exit(1)
}

func convert(raw []byte, source, generated string) (llmprice.Catalog, error) {
	var src map[string]map[string]any
	if err := json.Unmarshal(raw, &src); err != nil {
		return llmprice.Catalog{}, fmt.Errorf("parse: %w", err)
	}
	// Sorted, and unprefixed names before routed ones ("x" before
	// "vertex_ai/x"), so a name two entries reduce to always keeps the same
	// price and the output is the same on every run.
	names := make([]string, 0, len(src))
	for name := range src {
		names = append(names, name)
	}
	sort.Slice(names, func(i, j int) bool {
		pi, pj := strings.Count(names[i], "/"), strings.Count(names[j], "/")
		if pi != pj {
			return pi < pj
		}
		return names[i] < names[j]
	})
	seen := map[string]bool{}
	cat := llmprice.Catalog{Source: source, Generated: generated}
	for _, name := range names {
		entry := src[name]
		provider, ok := providers[str(entry["litellm_provider"])]
		if !ok {
			// vertex_ai-language-models, vertex_ai-anthropic_models, ...
			if strings.HasPrefix(str(entry["litellm_provider"]), "vertex_ai") {
				provider = "vertex_ai"
			} else {
				continue
			}
		}
		op, ok := modes[str(entry["mode"])]
		if !ok {
			continue
		}
		model := strings.ToLower(name)
		for _, p := range routePrefixes {
			model = strings.TrimPrefix(model, p)
		}
		model = strings.TrimPrefix(model, "vertex_ai/")
		if provider == "bedrock" && strings.Contains(model, "/") {
			continue // regional and commitment variants
		}
		m := parseModel(provider, model, op, entry)
		if len(m.Rates) == 0 {
			continue
		}
		k := provider + "\x00" + model + "\x00" + op
		if seen[k] {
			continue
		}
		seen[k] = true
		cat.Models = append(cat.Models, m)
	}
	sort.Slice(cat.Models, func(i, j int) bool {
		a, b := cat.Models[i], cat.Models[j]
		if a.Provider != b.Provider {
			return a.Provider < b.Provider
		}
		if a.Model != b.Model {
			return a.Model < b.Model
		}
		return a.Operation < b.Operation
	})
	return cat, nil
}

func parseModel(provider, model, op string, entry map[string]any) llmprice.Model {
	m := llmprice.Model{Provider: provider, Model: model, Operation: op, Rates: map[string]llmprice.Rates{}}
	tiers := map[uint64]map[string]llmprice.Rates{}
	sheet := func(tierK uint64, service string) (map[string]llmprice.Rates, string) {
		if tierK == 0 {
			return m.Rates, service
		}
		if tiers[tierK] == nil {
			tiers[tierK] = map[string]llmprice.Rates{}
		}
		return tiers[tierK], service
	}
	keys := make([]string, 0, len(entry))
	for k := range entry {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v, ok := entry[k].(float64)
		if !ok {
			if k == "search_context_cost_per_query" {
				if q, ok := entry[k].(map[string]any); ok {
					if medium, ok := q["search_context_size_medium"].(float64); ok {
						r := m.Rates[""]
						setUnit(&r, "web_search_call", medium)
						m.Rates[""] = r
					}
				}
			}
			continue
		}
		if kind, ok := unitFields[k]; ok {
			r := m.Rates[""]
			setUnit(&r, kind, v)
			m.Rates[""] = r
			continue
		}
		for _, f := range tokenFields {
			if !strings.HasPrefix(k, f.name) {
				continue
			}
			sm := suffixRE.FindStringSubmatch(k[len(f.name):])
			if sm == nil {
				break
			}
			var tierK uint64
			if sm[1] != "" {
				tierK, _ = strconv.ParseUint(sm[1], 10, 64)
			}
			service := llmprice.ServiceTier(sm[2])
			sheets, svc := sheet(tierK, service)
			r := sheets[svc]
			setToken(&r, f.bucket, perMillion(v))
			sheets[svc] = r
			break
		}
	}
	for k, sheets := range tiers {
		m.Tiers = append(m.Tiers, llmprice.Tier{Name: fmt.Sprintf("above_%dk", k), MinInputTokens: k * 1000, Rates: sheets})
	}
	sort.Slice(m.Tiers, func(i, j int) bool { return m.Tiers[i].MinInputTokens < m.Tiers[j].MinInputTokens })
	// A sheet that only carries units still needs the standard key present.
	if _, ok := m.Rates[""]; !ok && len(m.Rates) > 0 {
		m.Rates[""] = llmprice.Rates{}
	}
	return m
}

func perMillion(usdPerToken float64) float64 {
	return math.Round(usdPerToken*1e6*1e6) / 1e6
}

func setToken(r *llmprice.Rates, bucket string, v float64) {
	p := &v
	switch bucket {
	case "input":
		r.Input = p
	case "cache_read":
		r.CacheRead = p
	case "cache_write_5m":
		r.CacheWrite5m = p
	case "cache_write_1h":
		r.CacheWrite1h = p
	case "output":
		r.Output = p
	case "reasoning":
		r.Reasoning = p
	case "audio_in":
		r.AudioIn = p
	case "audio_out":
		r.AudioOut = p
	case "image_in":
		r.ImageIn = p
	}
}

func setUnit(r *llmprice.Rates, kind string, v float64) {
	if r.Units == nil {
		r.Units = map[string]float64{}
	}
	r.Units[kind] = v
}

func str(v any) string {
	s, _ := v.(string)
	return s
}
