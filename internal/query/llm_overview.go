package query

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

// The AI view (ADR 0011): whether a project has LLM calls at all, and what
// they cost in a window, by model, endpoint and consumer. Costs are priced at
// read time per price group, as request detail and the Consumers page are.

// aiTopN is how many models, endpoints and consumers the overview lists.
const aiTopN = 10

type aiPresenceOutput struct {
	Body struct {
		HasCalls bool `json:"has_calls" doc:"Whether the project has any LLM call still kept (in any environment, app or time)."`
	}
}

type aiModelSpend struct {
	Provider string `json:"provider" doc:"Provider as captured (openai, anthropic, bedrock...)."`
	Model    string `json:"model" doc:"Model as the provider answered (or as requested when it did not say)."`
	aiSpend
	Errors uint64 `json:"errors" doc:"Calls that failed."`
}

type aiEndpointSpend struct {
	Method string `json:"method" doc:"HTTP method of the endpoint that made the calls."`
	Path   string `json:"path" doc:"Route template of the endpoint that made the calls."`
	aiSpend
}

type aiConsumerSpend struct {
	ConsumerID   string `json:"consumer_id" doc:"The consumer the SDK identified."`
	ConsumerName string `json:"consumer_name" doc:"Its latest display name; empty when the SDK reported none."`
	aiSpend
}

type aiUnpricedModel struct {
	Provider string `json:"provider" doc:"Provider as captured."`
	Model    string `json:"model" doc:"Model the price catalog has no price for."`
	Calls    uint64 `json:"calls" doc:"Its calls in the window, left out of every cost."`
}

type aiOverviewInput struct {
	RangeInput
	WindowInput
	App string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
}

type aiOverviewOutput struct {
	Body struct {
		Range         string            `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (custom for from/to)."`
		From          time.Time         `json:"from" doc:"Start of the window (inclusive)."`
		To            time.Time         `json:"to" doc:"End of the window (exclusive)."`
		Totals        aiSpend           `json:"totals" doc:"Every LLM call in the window."`
		Errors        uint64            `json:"errors" doc:"Calls that failed."`
		DurationP50Ms *float64          `json:"duration_p50_ms" doc:"Median call duration; null without calls."`
		DurationP95Ms *float64          `json:"duration_p95_ms" doc:"95th percentile call duration; null without calls."`
		TTFTP95Ms     *float64          `json:"ttft_p95_ms" doc:"95th percentile time to first token of streamed calls; null without any."`
		Models        []aiModelSpend    `json:"models" doc:"Models by cost, then calls (at most 10)."`
		Endpoints     []aiEndpointSpend `json:"endpoints" doc:"Endpoints whose requests made calls, by cost, then calls (at most 10)."`
		Unlinked      aiSpend           `json:"unlinked" doc:"Calls not made while serving an endpoint: background jobs, and work handed off without its route."`
		Consumers     []aiConsumerSpend `json:"consumers" doc:"Identified consumers by cost, then calls (at most 10)."`
		Unpriced      []aiUnpricedModel `json:"unpriced" doc:"Models with calls the price catalog cannot price, most calls first; their calls are in no cost."`
	}
}

func registerAI(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-ai-presence",
		Method:      "GET",
		Path:        "/api/v1/ai/presence",
		Summary:     "Whether the project has LLM calls",
		Description: "Whether the project has any LLM call kept, so the AI view is offered only once an SDK has reported one." + readAccess,
		Tags:        []string{"Dashboard"},
		Security:    security,
	}, s.aiPresence)
	huma.Register(api, huma.Operation{
		OperationID: "get-ai-overview",
		Method:      "GET",
		Path:        "/api/v1/ai/overview",
		Summary:     "What the project's LLM calls cost",
		Description: "The LLM calls of the window (ADR 0011): their cost, tokens, errors and latency, and the models, endpoints and " +
			"consumers that spent the most. Costs are priced at read time from the price catalog; a gateway's reported cost wins, and " +
			"calls of a model the catalog cannot price are counted, listed in unpriced and left out of every cost." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.aiOverview)
}

func (s *Service) aiPresence(ctx context.Context, _ *ProjectInput) (*aiPresenceOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	var n uint64
	if err := s.ch.QueryRow(qctx, `SELECT count() FROM (SELECT 1 FROM api_llm_calls WHERE project_id = ? LIMIT 1)`, p.ProjectID).Scan(&n); err != nil {
		return nil, internalError("ai presence", err)
	}
	out := &aiPresenceOutput{}
	out.Body.HasCalls = n > 0
	return out, nil
}

func (s *Service) aiOverview(ctx context.Context, in *aiOverviewInput) (*aiOverviewOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	out := &aiOverviewOutput{}
	b := &out.Body
	b.Range, b.From, b.To = w.name, w.from, w.to
	b.Models, b.Endpoints, b.Consumers, b.Unpriced = []aiModelSpend{}, []aiEndpointSpend{}, []aiConsumerSpend{}, []aiUnpricedModel{}

	qctx, cancel := queryCtx(ctx)
	defer cancel()
	// The window's rollup (1m or 1h, as the traffic reads pick); the per-consumer one is hourly,
	// so a sub-hour window reads the consumers from the raw calls.
	rollup := strings.Replace(w.table, "api_requests", "api_llm", 1)
	inWindow := where + " AND bucket >= ? AND bucket < ?"
	windowArgs := append(append([]any{}, args...), w.from, w.to)

	var dur, ttft []float64
	if err := s.ch.QueryRow(qctx, `SELECT sum(errors), quantilesTDigestMerge(0.5, 0.95, 0.99)(duration),
		quantilesTDigestIfMerge(0.5, 0.95, 0.99)(ttft) FROM `+rollup+` WHERE `+inWindow, windowArgs...).Scan(&b.Errors, &dur, &ttft); err != nil {
		return nil, internalError("ai overview latency", err)
	}

	models := map[string]*aiModelSpend{}
	if err := s.llmSpendBy(qctx, rollup, false, []string{"provider", "model"}, inWindow, windowArgs, func(d []string, sp aiSpend, errs uint64) {
		b.Totals.add(sp)
		k := d[0] + "\x00" + d[1]
		m := models[k]
		if m == nil {
			m = &aiModelSpend{Provider: d[0], Model: d[1]}
			models[k] = m
		}
		m.add(sp)
		m.Errors += errs
	}); err != nil {
		return nil, internalError("ai overview models", err)
	}
	if b.Totals.Calls == 0 {
		return out, nil
	}
	b.DurationP50Ms, b.DurationP95Ms, b.TTFTP95Ms = quantileAt(dur, 0), quantileAt(dur, 1), quantileAt(ttft, 1)
	for _, m := range models {
		b.Models = append(b.Models, *m)
		if m.UnpricedCalls > 0 {
			b.Unpriced = append(b.Unpriced, aiUnpricedModel{Provider: m.Provider, Model: m.Model, Calls: m.UnpricedCalls})
		}
	}
	b.Models = sortBySpend(b.Models, func(m aiModelSpend) aiSpend { return m.aiSpend }, func(m aiModelSpend) string { return m.Provider + "/" + m.Model })
	sort.Slice(b.Unpriced, func(i, j int) bool {
		if b.Unpriced[i].Calls != b.Unpriced[j].Calls {
			return b.Unpriced[i].Calls > b.Unpriced[j].Calls
		}
		return b.Unpriced[i].Model < b.Unpriced[j].Model
	})

	endpoints := map[string]*aiEndpointSpend{}
	if err := s.llmSpendBy(qctx, rollup, false, []string{"method", "path"}, inWindow, windowArgs, func(d []string, sp aiSpend, _ uint64) {
		if d[1] == "" {
			b.Unlinked.add(sp)
			return
		}
		k := d[0] + " " + d[1]
		e := endpoints[k]
		if e == nil {
			e = &aiEndpointSpend{Method: d[0], Path: d[1]}
			endpoints[k] = e
		}
		e.add(sp)
	}); err != nil {
		return nil, internalError("ai overview endpoints", err)
	}
	for _, e := range endpoints {
		b.Endpoints = append(b.Endpoints, *e)
	}
	b.Endpoints = sortBySpend(b.Endpoints, func(e aiEndpointSpend) aiSpend { return e.aiSpend }, func(e aiEndpointSpend) string { return e.Path + " " + e.Method })

	consumerTable, consumerWhere, raw := "api_llm_consumer_1h", inWindow, false
	if w.bucket < time.Hour {
		consumerTable, consumerWhere, raw = "api_llm_calls", where+" AND timestamp >= ? AND timestamp < ?", true
	}
	consumers := map[string]*aiConsumerSpend{}
	if err := s.llmSpendBy(qctx, consumerTable, raw, []string{"consumer_id"}, consumerWhere+" AND consumer_id != ''", windowArgs, func(d []string, sp aiSpend, _ uint64) {
		c := consumers[d[0]]
		if c == nil {
			c = &aiConsumerSpend{ConsumerID: d[0]}
			consumers[d[0]] = c
		}
		c.add(sp)
	}); err != nil {
		return nil, internalError("ai overview consumers", err)
	}
	for _, c := range consumers {
		b.Consumers = append(b.Consumers, *c)
	}
	b.Consumers = sortBySpend(b.Consumers, func(c aiConsumerSpend) aiSpend { return c.aiSpend }, func(c aiConsumerSpend) string { return c.ConsumerID })
	if err := s.consumerNames(qctx, p.ProjectID, b.Consumers); err != nil {
		return nil, internalError("ai overview consumer names", err)
	}
	return out, nil
}

// llmSpendBy sums the calls of table matching where by the dims columns and
// their price group, prices each group and hands it to fn with its dims and
// errors. raw reads api_llm_calls; otherwise a rollup. dims and table are
// fixed column and table names, never input.
func (s *Service) llmSpendBy(ctx context.Context, table string, raw bool, dims []string, where string, args []any, fn func(dims []string, sp aiSpend, errors uint64)) error {
	sums, key, errs := llmRollSums, llmGroupKey, "sum(errors)"
	if raw {
		sums, key, errs = llmRawSums, strings.Replace(llmGroupKey, "cost_source", llmRawCostSource, 1), "countIf(status = 'error')"
	}
	cols := strings.Join(dims, ", ")
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`SELECT %s, %s, %s, %s FROM %s WHERE %s GROUP BY %s, %s`,
		cols, key, sums, errs, table, where, cols, llmGroupKey), args...)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	cat := priceCatalog()
	vals := make([]string, len(dims))
	for rows.Next() {
		var (
			g llmPriceGroup
			e uint64
		)
		dest := make([]any, 0, len(dims)+20)
		for i := range vals {
			dest = append(dest, &vals[i])
		}
		dest = append(append(dest, priceGroupDest(&g)...), &e)
		if err := rows.Scan(dest...); err != nil {
			return err
		}
		fn(append([]string(nil), vals...), g.spend(cat), e)
	}
	return rows.Err()
}

// consumerNames fills in the listed consumers' latest display names.
func (s *Service) consumerNames(ctx context.Context, project uuid.UUID, cs []aiConsumerSpend) error {
	if len(cs) == 0 {
		return nil
	}
	ids := make([]string, len(cs))
	for i, c := range cs {
		ids[i] = c.ConsumerID
	}
	rows, err := s.ch.Query(ctx, consumerSeen+" AND consumer_id IN ? GROUP BY consumer_id", project, ids)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	names := map[string]string{}
	for rows.Next() {
		var (
			id, name    string
			first, last time.Time
		)
		if err := rows.Scan(&id, &first, &last, &name); err != nil {
			return err
		}
		names[id] = name
	}
	for i := range cs {
		cs[i].ConsumerName = names[cs[i].ConsumerID]
	}
	return rows.Err()
}

// sortBySpend orders rows by cost, then calls, then name, and keeps the top aiTopN.
func sortBySpend[T any](rows []T, spend func(T) aiSpend, name func(T) string) []T {
	sort.Slice(rows, func(i, j int) bool {
		a, b := spend(rows[i]), spend(rows[j])
		if a.CostNUSD != b.CostNUSD {
			return a.CostNUSD > b.CostNUSD
		}
		if a.Calls != b.Calls {
			return a.Calls > b.Calls
		}
		return name(rows[i]) < name(rows[j])
	})
	return rows[:min(len(rows), aiTopN)]
}

// quantileAt is q[i] in milliseconds, or nil when there is none (no samples merge to NaN or 0).
func quantileAt(q []float64, i int) *float64 {
	if i >= len(q) || math.IsNaN(q[i]) || q[i] <= 0 {
		return nil
	}
	v := math.Round(q[i]*10) / 10
	return &v
}
