package query

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmprice"
)

// AI spend of consumers (ADR 0011): what each consumer's LLM calls cost in a
// window, priced per model at read time as request detail is.

// AISpend is what a set of LLM calls cost; consumerRow.AI and
// consumersOutput.AITotals carry it.
type AISpend struct {
	Calls         uint64 `json:"calls" doc:"LLM calls."`
	CostNUSD      uint64 `json:"cost_nusd" doc:"Cost of the priced calls, in nano-USD (1e-9 USD)."`
	UnpricedCalls uint64 `json:"unpriced_calls" doc:"Calls whose price is unknown (not in cost_nusd)."`
	InputTokens   uint64 `json:"input_tokens" doc:"Input tokens of every bucket (uncached, cache reads and writes, audio, image)."`
	OutputTokens  uint64 `json:"output_tokens" doc:"Output tokens of every bucket (output, reasoning, audio)."`
}

func (a *AISpend) add(b AISpend) {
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

// spend prices the group made at (its price period's start), failed of
// its calls having failed with an answer from the provider: what a gateway reported for gateway-costed
// calls, else the project's override or the catalog's price, else unpriced.
// A group that reported no usage at all is unpriced for its successful
// calls (never $0.00); its failed calls cost nothing.
func (g llmPriceGroup) spend(pr *llmprice.Pricer, at time.Time, failed uint64) AISpend {
	out := AISpend{Calls: g.Calls, InputTokens: g.Usage.in(), OutputTokens: g.Usage.out()}
	if g.CostSource == "provider" {
		out.CostNUSD = g.ProviderCostNUSD
		return out
	}
	// The group sums its calls' tokens, so a failed call cannot be told from
	// a successful one inside it. Priced as one: a group whose calls all
	// failed is failed (with no usage it costs $0); any other group is priced
	// on its summed usage, its failed calls included, as the provider bills
	// any tokens a failed call used. A group with no usage at all leaves its
	// successful calls unpriced and its failed ones at $0. Known limit: in a
	// group that also has usage, a successful call that reported none adds
	// $0 rather than counting as unpriced (only the raw calls can tell).
	// Copies of one call stored twice are summed twice, as in every rollup.
	status := "ok"
	if failed >= g.Calls {
		status = "error"
	}
	cost, _ := priceCall(pr, LLMCallOut{Timestamp: at, Provider: g.Provider, ResponseModel: g.Model, Operation: g.Operation, Status: status,
		PricingTier: g.PricingTier, ServiceTier: g.ServiceTier, Usage: g.Usage, Units: g.Units, UnitKind: g.UnitKind}, nil)
	if cost == nil {
		out.UnpricedCalls = g.Calls
		if g.Usage.in()+g.Usage.out() == 0 && g.Units == 0 {
			out.UnpricedCalls = g.Calls - min(failed, g.Calls)
		}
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
// consumer in the window, from one read so the two always agree. It reads the
// hourly consumer rollup when the window is hour-aligned and only range,
// environment and app narrow it; otherwise (a sub-hour bucket, or a route or
// group filter the rollup does not carry) the raw calls. A route filter keeps
// the calls made on that route; a group filter keeps the consumers its
// requests put in that group (a background task's calls carry the consumer
// but not its group). A request status filter does not apply to calls.
func (s *Service) consumersAISpend(ctx context.Context, project uuid.UUID, w window, in *consumersInput, ids []string) (map[string]AISpend, AISpend, bool, error) {
	byConsumer := map[string]AISpend{}
	var total AISpend
	where, args := tenantFilter(project, in.Env)
	where, args, err := withApp(where, args, in.App)
	if err != nil {
		return nil, total, false, err
	}
	raw := w.bucket < time.Hour || in.Method != "" || in.Path != "" || in.Group != "" || in.GroupContains != "" || in.PathContains != ""
	table, ts := "api_llm_consumer_1h", "bucket"
	clauses := []string{where, "consumer_id != ''", ts + " >= ?", ts + " < ?"}
	args = append(args, w.from, w.to)
	if raw {
		table, ts = "api_llm_calls", "timestamp"
		clauses[2], clauses[3] = "timestamp >= ?", "timestamp < ?"
		if in.Method != "" {
			clauses, args = append(clauses, "method = ?"), append(args, strings.ToUpper(in.Method))
		}
		if in.Path != "" {
			clauses, args = append(clauses, "path = ?"), append(args, in.Path)
		}
		if in.PathContains != "" {
			clauses, args = append(clauses, "positionCaseInsensitiveUTF8(path, ?) > 0"), append(args, in.PathContains)
		}
		if in.Group != "" || in.GroupContains != "" {
			// The group is read from the consumers' requests in the window, not from the calls.
			reqWhere, reqArgs := tenantFilter(project, in.Env)
			reqWhere, reqArgs, _ = withApp(reqWhere, reqArgs, in.App)
			group := []string{reqWhere, "timestamp >= ?", "timestamp < ?"}
			reqArgs = append(reqArgs, w.from, w.to)
			if in.Group != "" {
				group, reqArgs = append(group, "consumer_group = ?"), append(reqArgs, in.Group)
			}
			if in.GroupContains != "" {
				group, reqArgs = append(group, "positionCaseInsensitiveUTF8(consumer_group, ?) > 0"), append(reqArgs, in.GroupContains)
			}
			clauses = append(clauses, "consumer_id IN (SELECT DISTINCT consumer_id FROM api_requests WHERE "+strings.Join(group, " AND ")+")")
			args = append(args, reqArgs...)
		}
	}
	// One pass: listed consumers by id, everyone else under "" (still in the total).
	listed := "''"
	if len(ids) > 0 {
		listed, args = "if(consumer_id IN ?, consumer_id, '')", append([]any{ids}, args...)
	}
	pr, err := s.llmPricer(ctx, project)
	if err != nil {
		return nil, total, false, err
	}
	err = s.llmSpendBy(ctx, pr, table, raw, []string{listed}, strings.Join(clauses, " AND "), args, func(d []string, sp AISpend, _ uint64) {
		total.add(sp)
		if d[0] != "" {
			cur := byConsumer[d[0]]
			cur.add(sp)
			byConsumer[d[0]] = cur
		}
	})
	return byConsumer, total, pr.Degraded, err
}

// llmSpendBy sums the calls of table matching where by the dims expressions
// and their price group, prices each group with pr and hands it to fn with
// its dims and failed calls. raw reads api_llm_calls (or a subquery of its
// columns); otherwise a rollup. args are the dims' arguments, then where's.
// table and dims are fixed SQL, never input. When pr has overrides that
// start on a given day, each group is also split by price period, so calls
// before and after the day are priced apart. Every row counts towards a
// sum, so a read past the row cap fails rather than being cut short
// (queryCtx's "break" would drop spend silently).
func (s *Service) llmSpendBy(ctx context.Context, pr *llmprice.Pricer, table string, raw bool, dims []string, where string, args []any, fn func(dims []string, sp AISpend, failed uint64)) error {
	// answered counts the failed calls the provider answered with an error
	// (llmprice.ProviderAnswered), which cost $0 without usage; a client-side
	// failure may still have been billed. The rollups keep no error type, so
	// there every failed call counts as answered (a known limit).
	sums, key, failed, answered, ts := llmRollSums, llmGroupKey, "sum(errors)", "sum(errors)", "bucket"
	if raw {
		sums, key, failed, ts = llmRawSums, strings.Replace(llmGroupKey, "cost_source", llmRawCostSource, 1), "countIf(status = 'error')", "timestamp"
		answered = "countIf(status = 'error' AND " + llmprice.ProviderAnsweredSQL("error_type") + ")"
	}
	sel, by := make([]string, len(dims)), make([]string, len(dims))
	for i, d := range dims {
		sel[i], by[i] = fmt.Sprintf("%s AS d%d", d, i), fmt.Sprintf("d%d", i)
	}
	segment, bounds := priceSegment(pr, ts)
	period, groupPeriod := "toUInt32(0) AS price_period", ""
	if segment != "" {
		period, groupPeriod = segment+" AS price_period", ", price_period"
	}
	ctx = clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time":   15,
		"max_result_rows":      100_000,
		"result_overflow_mode": "throw",
	}))
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`SELECT %s, %s, %s, %s, %s, %s FROM %s WHERE %s GROUP BY %s, %s%s`,
		strings.Join(sel, ", "), key, sums, failed, answered, period, table, where, strings.Join(by, ", "), llmGroupKey, groupPeriod), args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	vals := make([]string, len(dims))
	for rows.Next() {
		var (
			g   llmPriceGroup
			n   uint64
			seg uint32
		)
		dest := make([]any, 0, len(dims)+21)
		for i := range vals {
			dest = append(dest, &vals[i])
		}
		var answeredN uint64
		dest = append(append(dest, priceGroupDest(&g)...), &n, &answeredN, &seg)
		if err := rows.Scan(dest...); err != nil {
			return err
		}
		fn(append([]string(nil), vals...), g.spend(pr, segmentStart(bounds, seg), answeredN), n)
	}
	return rows.Err()
}
