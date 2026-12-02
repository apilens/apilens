// Package llmprice prices LLM calls (ADR 0011). The catalog is converted
// from LiteLLM's MIT-licensed model price map by `go run
// ./internal/llmprice/sync` and embedded, so a self-hosted install prices
// calls offline. Prices are USD per million tokens (or per unit for images,
// seconds, characters and queries); cost is returned in nano-USD.
package llmprice

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Rates is one price sheet, USD per million tokens. A nil rate means the
// source had no price for that bucket; Cost falls back as documented there.
type Rates struct {
	Input        *float64 `json:"input,omitempty"`
	CacheRead    *float64 `json:"cache_read,omitempty"`
	CacheWrite5m *float64 `json:"cache_write_5m,omitempty"`
	CacheWrite1h *float64 `json:"cache_write_1h,omitempty"`
	Output       *float64 `json:"output,omitempty"`
	Reasoning    *float64 `json:"reasoning,omitempty"`
	AudioIn      *float64 `json:"audio_in,omitempty"`
	AudioOut     *float64 `json:"audio_out,omitempty"`
	ImageIn      *float64 `json:"image_in,omitempty"`
	// Units prices non-token billing by unit kind ("image", "second",
	// "character", "query", "web_search_call"), USD per unit.
	Units map[string]float64 `json:"units,omitempty"`
}

// Tier is a context-length price sheet: it applies when the call's input
// (uncached, cache reads and cache writes together) exceeds MinInputTokens.
type Tier struct {
	Name           string           `json:"name"`
	MinInputTokens uint64           `json:"min_input_tokens"`
	Rates          map[string]Rates `json:"rates"`
}

// Model is one priced model. Rates is keyed by service tier: "" (standard),
// "batch", "flex", "priority".
type Model struct {
	Provider  string           `json:"provider"`
	Model     string           `json:"model"`
	Operation string           `json:"operation"`
	Rates     map[string]Rates `json:"rates"`
	Tiers     []Tier           `json:"tiers,omitempty"`
}

// Catalog is the embedded price list.
type Catalog struct {
	Source    string  `json:"source"`
	Generated string  `json:"generated"`
	Models    []Model `json:"models"`

	byKey map[string]*Model
}

//go:embed catalog.json
var embedded []byte

var (
	defaultOnce sync.Once
	defaultCat  *Catalog
	defaultErr  error
)

// Default returns the embedded catalog.
func Default() (*Catalog, error) {
	defaultOnce.Do(func() { defaultCat, defaultErr = Parse(embedded) })
	return defaultCat, defaultErr
}

// Parse loads a catalog from its JSON form.
func Parse(b []byte) (*Catalog, error) {
	var c Catalog
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("llmprice: parse catalog: %w", err)
	}
	c.index()
	return &c, nil
}

func (c *Catalog) index() {
	c.byKey = make(map[string]*Model, len(c.Models))
	for i := range c.Models {
		m := &c.Models[i]
		sort.Slice(m.Tiers, func(a, b int) bool { return m.Tiers[a].MinInputTokens > m.Tiers[b].MinInputTokens })
		c.byKey[key(m.Provider, m.Model, m.Operation)] = m
	}
}

func key(provider, model, operation string) string {
	return provider + "\x00" + normalizeModel(model) + "\x00" + priceOperation(operation)
}

// firstParty are the providers whose list price a model name falls back to
// when the calling provider (a gateway, Azure, a proxy) has no entry of its
// own. Such a match is approximate.
var firstParty = []string{"openai", "anthropic", "gemini", "mistral", "xai", "deepseek", "cohere"}

// Match is a lookup result. Exact is false when the price came from another
// provider's entry for the same model name.
type Match struct {
	Model *Model
	Exact bool
}

// Lookup finds the price entry of a call, or ok=false when the model is
// unknown (its cost is then NULL, never 0).
func (c *Catalog) Lookup(provider, model, operation string) (Match, bool) {
	if c == nil || model == "" {
		return Match{}, false
	}
	provider = strings.ToLower(strings.TrimSpace(provider))
	op := priceOperation(operation)
	for _, name := range candidates(model) {
		if m, ok := c.byKey[key(provider, name, op)]; ok {
			return Match{Model: m, Exact: true}, true
		}
	}
	for _, name := range candidates(model) {
		for _, fp := range firstParty {
			if m, ok := c.byKey[key(fp, name, op)]; ok {
				return Match{Model: m}, true
			}
		}
	}
	// A dated snapshot the catalog lacks ("claude-sonnet-4-5-20250929",
	// "gpt-4o-2024-11-20") prices as its alias, flagged not exact.
	if base := undated(normalizeModel(model)); base != "" {
		if m, ok := c.Lookup(provider, base, operation); ok {
			return Match{Model: m.Model}, true
		}
	}
	return Match{}, false
}

var datedSuffix = regexp.MustCompile(`-(\d{8}|\d{4}-\d{2}-\d{2})$`)

// undated is the model without a trailing release date, or "" when it has none.
func undated(model string) string {
	if loc := datedSuffix.FindStringIndex(model); loc != nil && loc[0] > 0 {
		return model[:loc[0]]
	}
	return ""
}

// candidates are the spellings a model name may be catalogued under: as
// sent, without a "provider/" prefix, and a fine-tune reduced to its base.
func candidates(model string) []string {
	m := normalizeModel(model)
	out := []string{m}
	if i := strings.LastIndex(m, "/"); i >= 0 {
		out = append(out, m[i+1:])
	}
	// A Bedrock cross-region inference profile ("us.anthropic.claude-...")
	// prices as its model when the catalog has no entry for the profile.
	if i := strings.Index(m, "."); i > 0 && bedrockRegions[m[:i]] {
		out = append(out, m[i+1:])
	}
	if strings.HasPrefix(m, "ft:") {
		// ft:gpt-4o-mini-2024-07-18:org:name:id prices as ft:gpt-4o-mini-2024-07-18.
		parts := strings.SplitN(m, ":", 3)
		if len(parts) >= 2 {
			out = append(out, "ft:"+parts[1], parts[1])
		}
	}
	return out
}

func normalizeModel(m string) string { return strings.ToLower(strings.TrimSpace(m)) }

var bedrockRegions = map[string]bool{"us": true, "eu": true, "apac": true, "au": true, "jp": true, "ca": true, "global": true, "us-gov": true}

// priceOperation folds the operations that share a chat price.
func priceOperation(op string) string {
	switch strings.ToLower(strings.TrimSpace(op)) {
	case "", "chat", "text_completion", "generate_content", "responses", "invoke_agent", "execute_tool":
		return "chat"
	default:
		return strings.ToLower(strings.TrimSpace(op))
	}
}

// PricingTier names the context tier a call falls in: "" for the base
// price, otherwise the tier name (e.g. "above_200k").
func (c *Catalog) PricingTier(provider, model, operation string, inputTotal uint64) string {
	match, ok := c.Lookup(provider, model, operation)
	if !ok {
		return ""
	}
	for _, t := range match.Model.Tiers {
		if inputTotal > t.MinInputTokens {
			return t.Name
		}
	}
	return ""
}

// Usage is the token buckets of one call or a sum of calls. Buckets never
// overlap.
type Usage struct {
	Input, CacheRead, CacheWrite5m, CacheWrite1h uint64
	Output, Reasoning                            uint64
	AudioIn, AudioOut, ImageIn                   uint64
	Units                                        float64
	UnitKind                                     string
}

// Cost prices usage on a model at a pricing tier and service tier, in
// nano-USD. ok is false when a bucket in use has no price at all, so a
// partial price is never shown as the full cost. Fallbacks follow how the
// providers bill: cache reads and writes without their own price bill as
// input; a 1-hour cache write without its own price bills as a 5-minute
// one; reasoning bills as output; audio and image input bill as input and
// audio output as output.
func (m *Model) Cost(u Usage, pricingTier, serviceTier string) (uint64, bool) {
	r, ok := m.rates(pricingTier, serviceTier)
	if !ok {
		return 0, false
	}
	nusd, missing := r.cost(u, m.Rates[""].Units)
	return nusd, missing == ""
}

// cost prices usage on one sheet; missing names the first bucket in use
// with no price ("output", "unit:image", ...), when there is one, and the
// cost is then 0. standardUnits are the per-unit fees of the standard sheet,
// which other sheets usually leave out.
func (r Rates) cost(u Usage, standardUnits map[string]float64) (uint64, string) {
	input := r.Input
	cacheWrite5m := first(r.CacheWrite5m, input)
	lines := []struct {
		name string
		n    uint64
		rate *float64
	}{
		{"input", u.Input, input},
		{"cache_read", u.CacheRead, first(r.CacheRead, input)},
		{"cache_write_5m", u.CacheWrite5m, cacheWrite5m},
		{"cache_write_1h", u.CacheWrite1h, first(r.CacheWrite1h, cacheWrite5m)},
		{"output", u.Output, r.Output},
		{"reasoning", u.Reasoning, first(r.Reasoning, r.Output)},
		{"audio_in", u.AudioIn, first(r.AudioIn, input)},
		{"audio_out", u.AudioOut, first(r.AudioOut, r.Output)},
		{"image_in", u.ImageIn, first(r.ImageIn, input)},
	}
	usd := 0.0
	for _, l := range lines {
		if l.n == 0 {
			continue
		}
		if l.rate == nil {
			return 0, l.name
		}
		usd += float64(l.n) * *l.rate / 1e6
	}
	if u.Units > 0 {
		price, ok := r.Units[u.UnitKind]
		if !ok {
			// Per-unit fees (web search, images) are usually listed on the standard sheet only.
			price, ok = standardUnits[u.UnitKind]
		}
		if !ok {
			return 0, "unit:" + u.UnitKind
		}
		usd += u.Units * price
	}
	nusd := math.Round(usd * 1e9)
	if nusd >= math.MaxUint64 {
		return 0, "overflow" // a sum this large is broken input, not a price
	}
	return uint64(nusd), ""
}

// rates picks the sheet for a context tier and service tier, falling back to
// the standard service tier when the model has no sheet for the one asked.
func (m *Model) rates(pricingTier, serviceTier string) (Rates, bool) {
	sheets := m.Rates
	if pricingTier != "" {
		for _, t := range m.Tiers {
			if t.Name == pricingTier {
				sheets = t.Rates
				break
			}
		}
	}
	if r, ok := sheets[ServiceTier(serviceTier)]; ok {
		return r, true
	}
	r, ok := sheets[""]
	return r, ok
}

// ServiceTier maps the values providers report to the catalog's sheet keys.
func ServiceTier(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "batch", "batches":
		return "batch"
	case "flex":
		return "flex"
	case "priority", "scale":
		return "priority"
	default:
		return ""
	}
}

func first(rates ...*float64) *float64 {
	for _, r := range rates {
		if r != nil {
			return r
		}
	}
	return nil
}
