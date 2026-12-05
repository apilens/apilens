//go:build integration

package alerts_test

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/alerts"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// TestEvaluateAI seeds LLM calls in real ClickHouse and price overrides in
// Postgres and checks the AI metrics over the minute rollup and over the raw
// calls (which must agree): spend priced with the overrides and the list
// price (a gateway's reported cost as is, unpriced calls left out and
// counted, a window of only unpriced calls no data), the most calls one
// request made, the error rate and the TTFT p95, with the endpoint and
// consumer filters.
//
// Overrides: selfhosted/acme-7b priced at $1 in + $2 out per 1M (all
// history); every openai model 10% off and gpt-4o-mini 50% off, both from
// the day of the calls, so the day before is at list price.
//
// In the 5-minute window, production gets:
//
//	t1  POST /agent for acme: 12 calls of selfhosted/acme-7b (1M input,
//	    1M output each), one failed, the same call stored twice once
//	t2  POST /chat for bob: 2 calls asking gpt-4o-mini, answered by the
//	    dated snapshot gpt-4o-mini-2024-07-18 (1M input each), streamed
//	    with TTFT 100 and 300 ms
//	t3  POST /chat for bob: 1 openrouter call with a reported cost of
//	    $0.50, and 1 call of an unknown model (unpriced)
//	t4  POST /classify for carol: 1 call of an unknown model (unpriced)
//	t5  POST /health-ai for dave: 2 failed calls of a self-hosted model
//	    that was down, with no usage: $0, not unpriced
//
// The same calls a day earlier, and calls outside the window, of staging
// or of another app, are noise for the window.
func TestEvaluateAI(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	other := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, 'backoffice', 'Backoffice')`, other, seed.ProjectID); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour + 30*time.Second)
	window := alerts.WindowAt(now, 300)
	at := window.Start.Add(time.Minute)
	day := at.Truncate(24 * time.Hour)
	for _, o := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO llm_price_overrides (project_id, provider, model, kind, rates) VALUES ($1, 'selfhosted', 'acme-7b', 'price', '{"input": 1, "output": 2}')`, []any{seed.ProjectID}},
		{`INSERT INTO llm_price_overrides (project_id, provider, kind, discount_pct, effective_from) VALUES ($1, 'openai', 'discount', 10, $2)`, []any{seed.ProjectID, day}},
		{`INSERT INTO llm_price_overrides (project_id, provider, model, kind, discount_pct, effective_from) VALUES ($1, 'openai', 'gpt-4o-mini', 'discount', 50, $2)`, []any{seed.ProjectID, day}},
	} {
		if _, err := pool.Exec(ctx, o.sql, o.args...); err != nil {
			t.Fatal(err)
		}
	}

	reported := uint64(500_000_000)
	var rows []pipeline.LlmCallRow
	call := func(app uuid.UUID, env string, ts time.Time, f func(*pipeline.LlmCallRow)) {
		r := pipeline.LlmCallRow{ProjectID: seed.ProjectID, AppID: app, Environment: env, Timestamp: ts,
			Attribution: "request", Status: "ok", Attempt: 1, Operation: "chat", CaptureLayer: "L1"}
		f(&r)
		rows = append(rows, r)
	}
	seedEnv := func(app uuid.UUID, env string, ts time.Time) {
		for i := range 12 {
			call(app, env, ts.Add(time.Duration(i)*time.Second), func(r *pipeline.LlmCallRow) {
				r.TraceID, r.Method, r.Path, r.ConsumerID = "t1", "POST", "/agent", "acme"
				r.Provider, r.RequestModel, r.InputTokens, r.OutputTokens = "selfhosted", "acme-7b", 1_000_000, 1_000_000
				r.SpanID = uuid.NewString()[:16]
				if i == 3 {
					r.Status, r.ErrorType = "error", "rate_limit_error"
				}
			})
		}
		// A copy of the first call (two ingest replicas): one more row, the same call.
		rows = append(rows, rows[len(rows)-12])
		for i, ttft := range []float64{100, 300} {
			call(app, env, ts.Add(time.Duration(i)*time.Second), func(r *pipeline.LlmCallRow) {
				r.TraceID, r.Method, r.Path, r.ConsumerID = "t2", "POST", "/chat", "bob"
				r.Provider, r.RequestModel, r.ResponseModel = "openai", "gpt-4o-mini", "gpt-4o-mini-2024-07-18"
				r.InputTokens, r.Streaming, r.TTFTMs = 1_000_000, true, &ttft
			})
		}
		call(app, env, ts, func(r *pipeline.LlmCallRow) {
			r.TraceID, r.Method, r.Path, r.ConsumerID = "t3", "POST", "/chat", "bob"
			r.Provider, r.RequestModel, r.InputTokens, r.ProviderCostNUSD = "openrouter", "anthropic/claude-sonnet-4.5", 10, &reported
		})
		call(app, env, ts, func(r *pipeline.LlmCallRow) {
			r.TraceID, r.Method, r.Path, r.ConsumerID = "t3", "POST", "/chat", "bob"
			r.Provider, r.RequestModel, r.InputTokens = "openai", "nobody-knows-this-model", 1_000_000
		})
		call(app, env, ts, func(r *pipeline.LlmCallRow) {
			r.TraceID, r.Method, r.Path, r.ConsumerID = "t4", "POST", "/classify", "carol"
			r.Provider, r.RequestModel, r.InputTokens = "selfhosted", "nobody-priced-this", 1_000_000
		})
		for i := range 2 {
			call(app, env, ts.Add(time.Duration(i)*time.Second), func(r *pipeline.LlmCallRow) {
				r.TraceID, r.Method, r.Path, r.ConsumerID = "t5", "POST", "/health-ai", "dave"
				r.Provider, r.RequestModel, r.Status, r.ErrorType = "selfhosted", "down-7b", "error", "server_error"
				r.SpanID = uuid.NewString()[:16]
			})
		}
	}
	seedEnv(seed.AppID, "production", at)
	seedEnv(seed.AppID, "production", at.Add(-24*time.Hour)) // the day before: list price
	seedEnv(seed.AppID, "staging", at)
	seedEnv(other, "production", at)
	seedEnv(seed.AppID, "production", window.Start.Add(-time.Minute)) // every call of it before the window
	seedEnv(seed.AppID, "production", window.End)
	if err := pipeline.ClickHouseInserters(conn).LlmCalls(ctx, rows); err != nil {
		t.Fatal(err)
	}

	cat, err := llmprice.Default()
	if err != nil {
		t.Fatal(err)
	}
	mini, _, ok := (&llmprice.Pricer{Catalog: cat}).Price(llmprice.Call{Provider: "openai", RequestModel: "gpt-4o-mini",
		ResponseModel: "gpt-4o-mini-2024-07-18", Operation: "chat", Usage: llmprice.Usage{Input: 2_000_000}})
	if !ok {
		t.Fatal("gpt-4o-mini has no list price")
	}
	// 13 rows of acme-7b at $3 (the copy is charged again, as the AI view's rollups do);
	// the two gpt-4o-mini calls at 50% off (the model's override beats the provider's 10%); $0.50 reported.
	agentUSD := 13 * 3.0
	chatUSD := float64(llmprice.Discount(mini, 50))/1e9 + 0.5
	chatListUSD := float64(mini)/1e9 + 0.5

	ev := alerts.NewEvaluator(conn, pool, logger, prometheus.NewRegistry())
	eval := func(t *testing.T, m alerts.Metric, f alerts.Filters, at time.Time) alerts.Result {
		t.Helper()
		res, err := ev.Evaluate(ctx, alerts.Rule{ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
			Metric: m, Condition: alerts.ConditionGT, Threshold: 0, WindowS: 300, Filters: f}, at)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	cases := []struct {
		name     string
		m        alerts.Metric
		f        alerts.Filters
		at       time.Time
		value    *float64 // nil: no data
		calls    uint64   // over the raw path; 0 skips the check
		unpriced uint64
	}{
		{"spend", alerts.MetricAISpendUSD, alerts.Filters{}, now, ptr(agentUSD + chatUSD), 20, 2},
		{"spend the day before is at list price", alerts.MetricAISpendUSD, alerts.Filters{}, now.Add(-24 * time.Hour), ptr(agentUSD + chatListUSD), 20, 2},
		{"spend of failed calls with no usage is $0", alerts.MetricAISpendUSD, alerts.Filters{Endpoint: "/health-ai"}, now, ptr(0.0), 2, 0},
		{"spend of an endpoint", alerts.MetricAISpendUSD, alerts.Filters{Endpoint: "POST /agent"}, now, ptr(agentUSD), 13, 0},
		{"spend of a consumer", alerts.MetricAISpendUSD, alerts.Filters{Consumer: "bob"}, now, ptr(chatUSD), 4, 1},
		{"spend of only unpriced calls is no data", alerts.MetricAISpendUSD, alerts.Filters{Endpoint: "/classify"}, now, nil, 1, 1},
		{"calls per request", alerts.MetricAICallsPerRequest, alerts.Filters{}, now, ptr(12.0), 19, 0},
		{"calls per request of /chat", alerts.MetricAICallsPerRequest, alerts.Filters{Endpoint: "/chat"}, now, ptr(2.0), 4, 0},
		{"error rate", alerts.MetricAIErrorRate, alerts.Filters{}, now, ptr(3.0 / 20), 20, 0},
		{"error rate of bob", alerts.MetricAIErrorRate, alerts.Filters{Consumer: "bob"}, now, ptr(0.0), 4, 0},
		{"ttft p95 over the streamed calls only", alerts.MetricAITTFTP95, alerts.Filters{}, now, ptr(300.0), 2, 0},
	}
	for _, raw := range []bool{false, true} {
		alerts.SetForceRawAI(raw)
		for _, tt := range cases {
			t.Run(map[bool]string{false: "rollup/", true: "raw/"}[raw]+tt.name, func(t *testing.T) {
				res := eval(t, tt.m, tt.f, tt.at)
				if tt.value == nil {
					if res.Value != nil || res.Breached || res.Unpriced != tt.unpriced {
						t.Fatalf("value %v unpriced %d, want no data, %d unpriced", deref(res.Value), res.Unpriced, tt.unpriced)
					}
					return
				}
				if res.Value == nil {
					t.Fatalf("no data (calls %d)", res.Requests)
				}
				tol := 1e-6
				if tt.m == alerts.MetricAITTFTP95 {
					tol = 15 // a t-digest of two values
				}
				if math.Abs(*res.Value-*tt.value) > tol || (tt.calls != 0 && res.Requests != tt.calls) || res.Unpriced != tt.unpriced {
					t.Fatalf("value %v over %d calls (%d unpriced), want %v over %d (%d unpriced)",
						*res.Value, res.Requests, res.Unpriced, *tt.value, tt.calls, tt.unpriced)
				}
				if !res.Breached && *tt.value > 0 {
					t.Error("> 0 should breach")
				}
			})
		}
	}
	alerts.SetForceRawAI(false)

	// A window without calls: spend and calls per request are 0, the rate and TTFT have no data.
	quiet := now.Add(-72 * time.Hour)
	for _, m := range alerts.AIMetrics {
		res, err := ev.Evaluate(ctx, alerts.Rule{ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
			Metric: m, Condition: alerts.ConditionGTE, Threshold: 0, WindowS: 300}, quiet)
		if err != nil {
			t.Fatal(err)
		}
		zero := m == alerts.MetricAISpendUSD || m == alerts.MetricAICallsPerRequest
		if zero != (res.Value != nil) || (zero && *res.Value != 0) {
			t.Errorf("%s over no calls = %v", m, res.Value)
		}
	}
}
