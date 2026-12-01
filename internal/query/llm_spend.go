package query

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmprice"
)

// AI spend of consumers (ADR 0011): what each consumer's LLM calls cost in a
// window, priced per model at read time as request detail is.

// aiSpend is what a set of LLM calls cost. Exported fields only through the
// JSON names; Huma documents them on the types that embed it.
type aiSpend struct {
	Calls         uint64 `json:"calls" doc:"LLM calls."`
	CostNUSD      uint64 `json:"cost_nusd" doc:"Cost of the priced calls, in nano-USD (1e-9 USD)."`
	UnpricedCalls uint64 `json:"unpriced_calls" doc:"Calls whose price is unknown (not in cost_nusd)."`
	InputTokens   uint64 `json:"input_tokens" doc:"Input tokens of every bucket (uncached, cache reads and writes, audio, image)."`
	OutputTokens  uint64 `json:"output_tokens" doc:"Output tokens of every bucket (output, reasoning, audio)."`
}

func (a *aiSpend) add(b aiSpend) {
	a.Calls += b.Calls
	a.CostNUSD += b.CostNUSD
	a.UnpricedCalls += b.UnpricedCalls
	a.InputTokens += b.InputTokens
	a.OutputTokens += b.OutputTokens
}

// llmPriceGroup is one row of LLM calls summed by everything their price
// depends on, from the raw calls or a rollup.
type llmPriceGroup struct {
	Provider, Model, Operation, PricingTier, ServiceTier, UnitKind, CostSource string
	Calls                                                                      uint64
	Usage                                                                      llmUsage
	Units                                                                      float64
	ProviderCostNUSD                                                           uint64
}

// spend prices the group: what a gateway reported for gateway-costed
// calls, else the catalog's price, else unpriced.
func (g llmPriceGroup) spend(cat *llmprice.Catalog) aiSpend {
	out := aiSpend{Calls: g.Calls, InputTokens: g.Usage.in(), OutputTokens: g.Usage.out()}
	if g.CostSource == "provider" {
		out.CostNUSD = g.ProviderCostNUSD
		return out
	}
	cost, _ := priceCall(cat, llmCallOut{Provider: g.Provider, ResponseModel: g.Model, Operation: g.Operation,
		PricingTier: g.PricingTier, ServiceTier: g.ServiceTier, Usage: g.Usage, Units: g.Units, UnitKind: g.UnitKind}, nil)
	if cost == nil {
		out.UnpricedCalls = g.Calls
		return out
	}
	out.CostNUSD = *cost
	return out
}

// The price key and the sums of a price group, over raw calls and over the
// rollups; scanned by scanPriceGroup after any leading key columns.
const (
	llmGroupKey = `provider, model, operation, pricing_tier, service_tier, unit_kind, cost_source`
	llmRawSums  = `count(), sum(input_tokens), sum(cache_read_tokens), sum(cache_write_5m_tokens),
		sum(cache_write_1h_tokens), sum(output_tokens), sum(reasoning_tokens), sum(audio_in_tokens),
		sum(audio_out_tokens), sum(image_in_tokens), sum(units), sum(ifNull(provider_cost_nusd, 0))`
	llmRollSums = `sum(calls), sum(input_tokens), sum(cache_read_tokens), sum(cache_write_5m_tokens),
		sum(cache_write_1h_tokens), sum(output_tokens), sum(reasoning_tokens), sum(audio_in_tokens),
		sum(audio_out_tokens), sum(image_in_tokens), sum(units), sum(provider_cost_nusd)`
	// cost_source of a raw call, as the rollups store it.
	llmRawCostSource = `if(provider_cost_nusd IS NULL, 'catalog', 'provider') AS cost_source`
)

func priceGroupDest(g *llmPriceGroup) []any {
	return []any{&g.Provider, &g.Model, &g.Operation, &g.PricingTier, &g.ServiceTier, &g.UnitKind, &g.CostSource,
		&g.Calls, &g.Usage.Input, &g.Usage.CacheRead, &g.Usage.CacheWrite5m, &g.Usage.CacheWrite1h, &g.Usage.Output,
		&g.Usage.Reasoning, &g.Usage.AudioIn, &g.Usage.AudioOut, &g.Usage.ImageIn, &g.Units, &g.ProviderCostNUSD}
}

// consumersAISpend is the AI spend of the listed consumers and of every
// consumer in the window. It reads the hourly consumer rollup when the
// window is hour-aligned and only range, environment and app narrow it;
// otherwise (a sub-hour bucket, or a route or group filter the rollup does
// not carry) the raw calls. A request status filter does not apply to calls.
func (s *Service) consumersAISpend(ctx context.Context, project uuid.UUID, w window, in *consumersInput, ids []string) (map[string]aiSpend, aiSpend, error) {
	byConsumer := map[string]aiSpend{}
	var total aiSpend
	where, args := tenantFilter(project, in.Env)
	where, args, err := withApp(where, args, in.App)
	if err != nil {
		return nil, total, err
	}
	raw := w.bucket < time.Hour || in.Method != "" || in.Path != "" || in.Group != "" || in.GroupContains != "" || in.PathContains != ""
	table, ts, sums, source := "api_llm_consumer_1h", "bucket", llmRollSums, "cost_source"
	clauses := []string{where, "consumer_id != ''"}
	if raw {
		table, ts, sums, source = "api_llm_calls", "timestamp", llmRawSums, llmRawCostSource
		if in.Method != "" {
			clauses, args = append(clauses, "method = ?"), append(args, strings.ToUpper(in.Method))
		}
		if in.Path != "" {
			clauses, args = append(clauses, "path = ?"), append(args, in.Path)
		}
		if in.Group != "" {
			clauses, args = append(clauses, "consumer_group = ?"), append(args, in.Group)
		}
		if in.GroupContains != "" {
			clauses, args = append(clauses, "positionCaseInsensitiveUTF8(consumer_group, ?) > 0"), append(args, in.GroupContains)
		}
		if in.PathContains != "" {
			clauses, args = append(clauses, "positionCaseInsensitiveUTF8(path, ?) > 0"), append(args, in.PathContains)
		}
	}
	clauses = append(clauses, ts+" >= ?", ts+" < ?")
	args = append(args, w.from, w.to)
	filter := strings.Join(clauses, " AND ")
	cat := priceCatalog()
	key := strings.Replace(llmGroupKey, "cost_source", source, 1)

	// table, ts, sums and key are fixed strings, never input.
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`SELECT %s, %s FROM %s WHERE %s GROUP BY %s`,
		key, sums, table, filter, llmGroupKey), args...)
	if err != nil {
		return nil, total, err
	}
	for rows.Next() {
		var g llmPriceGroup
		if err := rows.Scan(priceGroupDest(&g)...); err != nil {
			_ = rows.Close()
			return nil, total, err
		}
		total.add(g.spend(cat))
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil || len(ids) == 0 || total.Calls == 0 {
		return byConsumer, total, err
	}

	rows, err = s.ch.Query(ctx, fmt.Sprintf(`SELECT consumer_id, %s, %s FROM %s WHERE %s AND consumer_id IN ? GROUP BY consumer_id, %s`,
		key, sums, table, filter, llmGroupKey), append(args, ids)...)
	if err != nil {
		return nil, total, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			id string
			g  llmPriceGroup
		)
		if err := rows.Scan(append([]any{&id}, priceGroupDest(&g)...)...); err != nil {
			return nil, total, err
		}
		cur := byConsumer[id]
		cur.add(g.spend(cat))
		byConsumer[id] = cur
	}
	return byConsumer, total, rows.Err()
}
