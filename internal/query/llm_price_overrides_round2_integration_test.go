//go:build integration

package query_test

import (
	"fmt"
	"math"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts"
	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

// Review round 2 of P9 (items 3, 4, 5, 6).

type overviewOut struct {
	Totals struct {
		Calls         uint64 `json:"calls"`
		CostNUSD      uint64 `json:"cost_nusd"`
		UnpricedCalls uint64 `json:"unpriced_calls"`
	} `json:"totals"`
	PricingDegraded bool `json:"pricing_degraded"`
}

// TestPricingAgreesEverywhere: the overview (rollup), each call's detail,
// and the spend alert over the rollup and over the raw calls price alike:
// an override matches the answering model (not another model asked for)
// and its undated alias, and failed calls with no usage cost $0.
func TestPricingAgreesEverywhere(t *testing.T) {
	e := newPriceEnv(t)
	now := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Minute)
	at := now.Add(10 * time.Second)
	call := func(i int, f func(*pipeline.LlmCallRow)) pipeline.LlmCallRow {
		r := pipeline.LlmCallRow{ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(i) * time.Second), TraceID: fmt.Sprintf("cccc%028d", i), SpanID: fmt.Sprintf("%016d", i),
			Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", Operation: "chat", Status: "ok", Attempt: 1, CaptureLayer: "L1"}
		f(&r)
		return r
	}
	rows := []pipeline.LlmCallRow{
		// Asked for gpt-4o, answered by gpt-4o-mini: the override on gpt-4o-mini applies.
		call(0, func(r *pipeline.LlmCallRow) {
			r.Provider, r.RequestModel, r.ResponseModel, r.InputTokens, r.OutputTokens = "openai", "gpt-4o", "gpt-4o-mini", 1_000_000, 1_000_000
		}),
		// Asked for the override's model, answered by another: list price of the one that answered.
		call(1, func(r *pipeline.LlmCallRow) {
			r.Provider, r.RequestModel, r.ResponseModel, r.InputTokens = "openai", "gpt-4o-mini", "gpt-4o", 1_000_000
		}),
		// A self-hosted model that was down: failed with no usage, $0 and not unpriced.
		call(2, func(r *pipeline.LlmCallRow) {
			r.Provider, r.RequestModel, r.Status, r.ErrorType = "selfhosted", "down-7b", "error", "server_error"
		}),
	}
	if err := pipeline.ClickHouseInserters(e.conn).LlmCalls(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	e.expect(http.StatusCreated, e.do(http.MethodPost, priceBase, e.admin,
		map[string]any{"provider": "openai", "model": "gpt-4o-mini", "kind": "price", "rates": map[string]any{"input": 0.1}}, nil), "create")

	cat, err := llmprice.Default()
	if err != nil {
		t.Fatal(err)
	}
	list := &llmprice.Pricer{Catalog: cat}
	miniOut, _, _ := list.Price(llmprice.Call{Provider: "openai", ResponseModel: "gpt-4o-mini", Operation: "chat", Usage: llmprice.Usage{Output: 1_000_000}})
	gpt4o, _, _ := list.Price(llmprice.Call{Provider: "openai", ResponseModel: "gpt-4o", Operation: "chat", Usage: llmprice.Usage{Input: 1_000_000}})
	want := uint64(100_000_000) + miniOut + gpt4o // $0.10 own input + list output, then gpt-4o at list

	var ov overviewOut
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/overview?range=1h", uuid.Nil, nil, &ov), "overview")
	if ov.Totals.CostNUSD != want || ov.Totals.UnpricedCalls != 0 || ov.Totals.Calls != 3 || ov.PricingDegraded {
		t.Fatalf("overview = %+v, want cost %d and no unpriced call", ov, want)
	}
	var cs struct {
		Calls []struct {
			ID string `json:"id"`
		} `json:"calls"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/calls?range=1h", uuid.Nil, nil, &cs), "calls")
	var sum uint64
	for _, c := range cs.Calls {
		var one struct {
			Call struct {
				Provider       string  `json:"provider"`
				CostNUSD       *uint64 `json:"cost_nusd"`
				CostSource     string  `json:"cost_source"`
				UnpricedReason string  `json:"unpriced_reason"`
			} `json:"call"`
		}
		e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/calls/"+c.ID, uuid.Nil, nil, &one), "call detail")
		if one.Call.CostNUSD == nil || one.Call.UnpricedReason != "" {
			t.Fatalf("call %+v is unpriced", one.Call)
		}
		if one.Call.Provider == "selfhosted" && (*one.Call.CostNUSD != 0 || one.Call.CostSource != "failed") {
			t.Fatalf("failed call with no usage = %+v", one.Call)
		}
		sum += *one.Call.CostNUSD
	}
	if sum != want {
		t.Fatalf("call details add up to %d, the overview says %d", sum, want)
	}

	ev := alerts.NewEvaluator(e.conn, e.pool, testutil.Logger(t), nil)
	for name, f := range map[string]alerts.Filters{"rollup": {}, "raw": {Consumer: "acme"}} {
		res, err := ev.Evaluate(e.ctx, alerts.Rule{ID: uuid.New(), ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Metric: alerts.MetricAISpendUSD, Condition: alerts.ConditionGT, Threshold: 0, WindowS: 600, Filters: f}, now.Add(3*time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		if res.Value == nil || math.Abs(*res.Value-float64(want)/1e9) > 1e-9 || res.Unpriced != 0 {
			t.Fatalf("alert over the %s = %v (%d unpriced), want %v", name, res.Value, res.Unpriced, float64(want)/1e9)
		}
	}
}

// TestPricingSkipsBadOverride: a stored override that cannot be read is
// skipped, the others still apply, and AI reads say pricing is degraded.
func TestPricingSkipsBadOverride(t *testing.T) {
	e := newPriceEnv(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Minute)
	const trace = "dddd0000000000000000000000000001"
	if err := pipeline.ClickHouseInserters(e.conn).Requests(e.ctx, []pipeline.RequestRow{{
		ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production", Timestamp: at, Method: "POST",
		Path: "/chat", RawPath: "/chat", StatusCode: 200, ResponseTimeMs: 1000, TraceID: trace, SpanID: "00000000000000a1",
		ConsumerID: "acme", Sampled: true,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := pipeline.ClickHouseInserters(e.conn).LlmCalls(e.ctx, []pipeline.LlmCallRow{{ProjectID: e.seed.ProjectID, AppID: e.seed.AppID,
		Environment: "production", Timestamp: at.Add(10 * time.Millisecond), TraceID: trace, Attribution: "request", Method: "POST", Path: "/chat",
		ConsumerID: "acme", Provider: "selfhosted", RequestModel: "good", Operation: "chat", InputTokens: 1_000_000, Status: "ok", Attempt: 1,
		CaptureLayer: "L1", DurationMs: 100}}); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO llm_price_overrides (project_id, provider, model, kind, rates) VALUES ($1, 'selfhosted', 'good', 'price', '{"input": 2}')`,
		`INSERT INTO llm_price_overrides (project_id, provider, model, kind, rates) VALUES ($1, 'selfhosted', 'bad', 'price', '{"input": "two"}')`,
	} {
		if _, err := e.pool.Exec(e.ctx, q, e.seed.ProjectID); err != nil {
			t.Fatal(err)
		}
	}
	var ov overviewOut
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/overview?range=1h", uuid.Nil, nil, &ov), "overview")
	if ov.Totals.CostNUSD != 2e9 || !ov.PricingDegraded {
		t.Fatalf("with a bad override row: %+v, want the good one applied ($2) and pricing_degraded", ov)
	}
	// The request drawer.
	var ids struct {
		Requests []struct {
			ID string `json:"id"`
		} `json:"requests"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/requests?range=1h", uuid.Nil, nil, &ids), "request log")
	if len(ids.Requests) != 1 {
		t.Fatalf("requests = %+v", ids)
	}
	var d struct {
		LlmCalls []struct {
			CostNUSD *uint64 `json:"cost_nusd"`
		} `json:"llm_calls"`
		PricingDegraded bool `json:"pricing_degraded"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/requests/"+ids.Requests[0].ID, uuid.Nil, nil, &d), "request detail")
	if len(d.LlmCalls) != 1 || d.LlmCalls[0].CostNUSD == nil || *d.LlmCalls[0].CostNUSD != 2e9 || !d.PricingDegraded {
		t.Fatalf("request drawer: %+v, want the call at $2 and pricing_degraded", d)
	}
	// Consumers' AI spend.
	var cs struct {
		AITotals *struct {
			CostNUSD uint64 `json:"cost_nusd"`
		} `json:"ai_totals"`
		PricingDegraded bool `json:"pricing_degraded"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/consumers?range=1h&ai=true", uuid.Nil, nil, &cs), "consumers")
	if cs.AITotals == nil || cs.AITotals.CostNUSD != 2e9 || !cs.PricingDegraded {
		t.Fatalf("consumers: %+v, want $2 and pricing_degraded", cs)
	}
	// A spend alert skips the bad row too, and says its value rests on degraded prices.
	res, err := alerts.NewEvaluator(e.conn, e.pool, testutil.Logger(t), nil).Evaluate(e.ctx, alerts.Rule{ID: uuid.New(), ProjectID: e.seed.ProjectID,
		AppID: e.seed.AppID, Environment: "production", Metric: alerts.MetricAISpendUSD, Condition: alerts.ConditionGT, WindowS: 600}, at.Add(5*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if res.Value == nil || *res.Value != 2 || !res.PricingDegraded {
		t.Fatalf("alert = %v degraded %v, want $2 and degraded", res.Value, res.PricingDegraded)
	}
}

// TestPriceOverridePathModels: models named by path keep every segment, so
// two of them are two overrides, and saving one unchanged is no conflict.
func TestPriceOverridePathModels(t *testing.T) {
	e := newPriceEnv(t)
	var a struct {
		ID    string `json:"id"`
		Model string `json:"model"`
	}
	body := map[string]any{"provider": "fireworks_ai", "model": "accounts/acme/models/x", "kind": "discount", "discount_pct": 10}
	e.expect(http.StatusCreated, e.do(http.MethodPost, priceBase, e.admin, body, &a), "create acme")
	e.expect(http.StatusCreated, e.do(http.MethodPost, priceBase, e.admin,
		map[string]any{"provider": "fireworks_ai", "model": "accounts/fireworks/models/x", "kind": "discount", "discount_pct": 10}, nil), "create fireworks")
	if a.Model != "accounts/acme/models/x" {
		t.Fatalf("stored model %q", a.Model)
	}
	e.expect(http.StatusOK, e.do(http.MethodPut, priceBase+"/"+a.ID, e.admin, body, nil), "unchanged save")
	body["model"] = "Fireworks_AI/accounts/acme/models/x"
	e.expect(http.StatusOK, e.do(http.MethodPut, priceBase+"/"+a.ID, e.admin, body, nil), "same key with the provider prefix")
}
