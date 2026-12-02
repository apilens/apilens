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
	"golang.org/x/sync/errgroup"
)

// The AI view (ADR 0011): whether a project has LLM calls at all, and what
// they cost in a window, by model, endpoint and consumer. Costs are priced at
// read time per price group, as request detail and the Consumers page are.

// aiTopN is how many models, endpoints, consumers and unpriced models the overview lists.
const aiTopN = 10

// aiConsumerCandidates is how many consumers, the most tokens first, the overview prices.
const aiConsumerCandidates = 500

type aiPresenceOutput struct {
	Body struct {
		HasCalls bool `json:"has_calls" doc:"Whether the project has any LLM call still kept (in any environment, app or time)."`
	}
}

type aiModelSpend struct {
	Provider string `json:"provider" doc:"Provider as captured (openai, anthropic, bedrock...)."`
	Model    string `json:"model" doc:"Model as the provider answered (or as requested when it did not say)."`
	AISpend
	Errors uint64 `json:"errors" doc:"Calls that failed."`
}

type aiEndpointSpend struct {
	Method string `json:"method" doc:"HTTP method of the endpoint that made the calls."`
	Path   string `json:"path" doc:"Route template of the endpoint that made the calls."`
	AISpend
}

type aiConsumerSpend struct {
	ConsumerID   string `json:"consumer_id" doc:"The consumer the SDK identified."`
	ConsumerName string `json:"consumer_name" doc:"Its latest display name; empty when the SDK reported none."`
	AISpend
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
		PricingDegraded bool              `json:"pricing_degraded" doc:"Some of the project's AI price overrides could not be read, so some costs may be at list price; try again shortly."`
		Range           string            `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (custom for from/to)."`
		From            time.Time         `json:"from" doc:"Start of the window (inclusive)."`
		To              time.Time         `json:"to" doc:"End of the window (exclusive)."`
		Totals          AISpend           `json:"totals" doc:"Every LLM call in the window."`
		Errors          uint64            `json:"errors" doc:"Calls that failed."`
		DurationP50Ms   *float64          `json:"duration_p50_ms" doc:"Median call duration; null without calls."`
		DurationP95Ms   *float64          `json:"duration_p95_ms" doc:"95th percentile call duration; null without calls."`
		TTFTP95Ms       *float64          `json:"ttft_p95_ms" doc:"95th percentile time to first token of streamed calls; null without any."`
		Models          []aiModelSpend    `json:"models" doc:"Models by cost, then calls (at most 10); a model with no known price sorts after every priced one."`
		Endpoints       []aiEndpointSpend `json:"endpoints" doc:"Endpoints whose requests made calls, by cost, then calls (at most 10); calls with no known price add nothing to the cost."`
		Unlinked        AISpend           `json:"unlinked" doc:"Calls not made while serving an endpoint: background jobs, and work handed off without its route."`
		Consumers       []aiConsumerSpend `json:"consumers" doc:"Identified consumers by cost, then calls (at most 10), among the 500 with the most tokens."`
		Unpriced        []aiUnpricedModel `json:"unpriced" doc:"Models with calls the price catalog cannot price, most calls first (at most 10; totals.unpriced_calls counts them all); their calls are in no cost."`
		Pending         uint64            `json:"pending" doc:"Calls frameworks reported as spans in the window that are still being linked to their request (D8; about a minute after their request ends, at most 10 minutes); they are in no total yet."`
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
	pr, err := s.llmPricer(qctx, p.ProjectID)
	if err != nil {
		return nil, internalError("ai pricing", err)
	}
	out.Body.PricingDegraded = pr.Degraded
	// The window's rollup (1m or 1h, as the traffic reads pick); the per-consumer one is hourly,
	// so a sub-hour window reads the consumers from the raw calls.
	rollup := strings.Replace(w.table, "api_requests", "api_llm", 1)
	inWindow := where + " AND bucket >= ? AND bucket < ?"
	windowArgs := append(append([]any{}, args...), w.from, w.to)
	consumerTable, consumerWhere, raw := "api_llm_consumer_1h", inWindow, false
	if w.bucket < time.Hour {
		consumerTable, consumerWhere, raw = "api_llm_calls", where+" AND timestamp >= ? AND timestamp < ?", true
	}
	// Only the consumers with the most tokens are priced (aiConsumerCandidates), so a project
	// that names every end user a consumer costs one bounded read; the top by cost is among them
	// unless a light user spends more than the heaviest hundreds.
	consumerWhere = fmt.Sprintf("%[1]s AND consumer_id != '' AND consumer_id IN (SELECT consumer_id FROM %[2]s WHERE %[1]s "+
		"AND consumer_id != '' GROUP BY consumer_id ORDER BY sum(input_tokens) + sum(output_tokens) DESC LIMIT %[3]d)",
		consumerWhere, consumerTable, aiConsumerCandidates)
	consumerArgs := append(append([]any{}, windowArgs...), windowArgs...)

	var dur, ttft []float64
	g, gctx := errgroup.WithContext(qctx)
	models := map[string]*aiModelSpend{}
	endpoints := map[string]*aiEndpointSpend{}
	consumers := map[string]*aiConsumerSpend{}
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT sum(errors), quantilesTDigestMerge(0.5, 0.95, 0.99)(duration),
			quantilesTDigestIfMerge(0.5, 0.95, 0.99)(ttft) FROM `+rollup+` WHERE `+inWindow, windowArgs...).Scan(&b.Errors, &dur, &ttft)
		return wrapErr("ai overview latency", err)
	})
	g.Go(func() error {
		return wrapErr("ai overview models", s.llmSpendBy(gctx, pr, rollup, false, []string{"provider", "model"}, inWindow, windowArgs, func(d []string, sp AISpend, failed uint64) {
			b.Totals.add(sp)
			k := d[0] + "\x00" + d[1]
			m := models[k]
			if m == nil {
				m = &aiModelSpend{Provider: d[0], Model: d[1]}
				models[k] = m
			}
			m.add(sp)
			m.Errors += failed
		}))
	})
	g.Go(func() error {
		return wrapErr("ai overview endpoints", s.llmSpendBy(gctx, pr, rollup, false, []string{"method", "path"}, inWindow, windowArgs, func(d []string, sp AISpend, _ uint64) {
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
		}))
	})
	g.Go(func() error {
		return wrapErr("ai overview consumers", s.llmSpendBy(gctx, pr, consumerTable, raw, []string{"consumer_id"}, consumerWhere, consumerArgs, func(d []string, sp AISpend, _ uint64) {
			c := consumers[d[0]]
			if c == nil {
				c = &aiConsumerSpend{ConsumerID: d[0]}
				consumers[d[0]] = c
			}
			c.add(sp)
		}))
	})
	g.Go(func() error {
		// The latest version of each call (FINAL: a retried export is one row,
		// and a call the reconcile job moved is marked moved), not yet moved.
		err := s.ch.QueryRow(gctx, `SELECT count() FROM api_llm_calls_pending FINAL WHERE `+where+
			` AND moved = 0 AND timestamp >= ? AND timestamp < ?`, append(append([]any{}, args...), w.from, w.to)...).Scan(&b.Pending)
		return wrapErr("ai overview pending", err)
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	if b.Totals.Calls == 0 {
		return out, nil
	}
	// A real 0 ms duration is kept; a TTFT of 0 is the empty If-state of no streamed call.
	b.DurationP50Ms, b.DurationP95Ms, b.TTFTP95Ms = quantileAt(dur, 0, true), quantileAt(dur, 1, true), quantileAt(ttft, 1, false)
	for _, m := range models {
		b.Models = append(b.Models, *m)
		if m.UnpricedCalls > 0 {
			b.Unpriced = append(b.Unpriced, aiUnpricedModel{Provider: m.Provider, Model: m.Model, Calls: m.UnpricedCalls})
		}
	}
	b.Models = topBySpend(b.Models, aiTopN, func(m aiModelSpend) AISpend { return m.AISpend }, func(m aiModelSpend) string { return m.Provider + "/" + m.Model })
	sort.Slice(b.Unpriced, func(i, j int) bool {
		if b.Unpriced[i].Calls != b.Unpriced[j].Calls {
			return b.Unpriced[i].Calls > b.Unpriced[j].Calls
		}
		return b.Unpriced[i].Model < b.Unpriced[j].Model
	})
	b.Unpriced = b.Unpriced[:min(len(b.Unpriced), aiTopN)]
	for _, e := range endpoints {
		b.Endpoints = append(b.Endpoints, *e)
	}
	b.Endpoints = topBySpend(b.Endpoints, aiTopN, func(e aiEndpointSpend) AISpend { return e.AISpend }, func(e aiEndpointSpend) string { return e.Path + " " + e.Method })
	for _, c := range consumers {
		b.Consumers = append(b.Consumers, *c)
	}
	b.Consumers = topBySpend(b.Consumers, aiTopN, func(c aiConsumerSpend) AISpend { return c.AISpend }, func(c aiConsumerSpend) string { return c.ConsumerID })
	if err := s.consumerNames(qctx, p.ProjectID, b.Consumers); err != nil {
		return nil, internalError("ai overview consumer names", err)
	}
	return out, nil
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

// quantileAt is q[i] in milliseconds, or nil when there is none: no samples merge to NaN, and,
// unless zero is a real value, to 0.
func quantileAt(q []float64, i int, zero bool) *float64 {
	if i >= len(q) || math.IsNaN(q[i]) || q[i] < 0 || (q[i] == 0 && !zero) {
		return nil
	}
	v := math.Round(q[i]*10) / 10
	return &v
}

// wrapErr is internalError for a failed read, nil for none.
func wrapErr(what string, err error) error {
	if err == nil {
		return nil
	}
	return internalError(what, err)
}
