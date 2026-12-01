//go:build integration

package pipeline_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

// LLM call rows land in api_llm_calls and roll up per endpoint and per
// consumer, keyed by everything the price depends on; gateway-costed rows
// stay in their own group (ADR 0011).
func TestDirectSinkLlmCallsAndRollups(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	sink := pipeline.NewDirectSink(config.SinkConfig{
		Ack: "flush", BatchSize: 1000, FlushInterval: 50 * time.Millisecond, QueueSize: 64,
		InsertTimeout: 10 * time.Second, RetryWindow: time.Second,
	}, pipeline.ClickHouseInserters(conn), logger, pipeline.NewMetrics(nil))
	runCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { _ = sink.Run(runCtx); close(done) }()
	defer func() { stop(); <-done }()

	project, app := uuid.New(), uuid.New()
	hour := time.Now().UTC().Truncate(time.Hour)
	ttft := 250.0
	gateway := uint64(7_000_000)
	call := func(at time.Time, consumer string, in, out uint64) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: project, AppID: app, Environment: "production", Timestamp: at,
			TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", SpanID: "00f067aa0ba902b7", Attribution: "request",
			Method: "POST", Path: "/summarize", ConsumerID: consumer, ConsumerName: consumer + " Inc", Provider: "anthropic",
			RequestModel: "claude-sonnet-4-5", ResponseModel: "claude-sonnet-4-5-20250929", Operation: "chat",
			InputTokens: in, CacheRead: 1000, OutputTokens: out, Status: "ok", Attempt: 1, DurationMs: 1000,
			CaptureLayer: "client", ToolCalls: []string{"search"}}
	}
	streamed := call(hour.Add(time.Minute), "acme", 100, 50)
	streamed.Streaming, streamed.TTFTMs = true, &ttft
	failed := call(hour.Add(2*time.Minute), "acme", 200, 0)
	failed.Status, failed.ErrorType = "error", "overloaded_error"
	viaGateway := call(hour.Add(3*time.Minute), "globex", 300, 70)
	viaGateway.ProviderCostNUSD = &gateway
	job := call(hour.Add(4*time.Minute), "", 400, 80)
	job.Attribution, job.Method, job.Path, job.JobName = "job", "", "", "nightly_digest"
	if err := sink.SubmitLlmCalls(ctx, []pipeline.LlmCallRow{streamed, failed, viaGateway, job}); err != nil {
		t.Fatal(err)
	}

	var raw uint64
	var model string
	var gotTTFT *float64
	if err := conn.QueryRow(ctx, `SELECT count(), any(model), anyIf(ttft_ms, streaming = 1) FROM api_llm_calls WHERE project_id = ?`, project).
		Scan(&raw, &model, &gotTTFT); err != nil {
		t.Fatal(err)
	}
	if raw != 4 || model != "claude-sonnet-4-5-20250929" || gotTTFT == nil || *gotTTFT != 250 {
		t.Fatalf("raw = %d rows, model %q, ttft %v", raw, model, gotTTFT)
	}

	type group struct {
		Path, Job, CostSource                    string
		Calls, Errors, Input, Cache, Output, Gwy uint64
	}
	read := func(table string) map[string]group {
		t.Helper()
		rows, err := conn.Query(ctx, `
			SELECT path, job_name, cost_source, sum(calls), sum(errors), sum(input_tokens), sum(cache_read_tokens),
			       sum(output_tokens), sum(provider_cost_nusd)
			FROM `+table+` WHERE project_id = ? AND model = 'claude-sonnet-4-5-20250929'
			GROUP BY path, job_name, cost_source`, project)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		out := map[string]group{}
		for rows.Next() {
			var g group
			if err := rows.Scan(&g.Path, &g.Job, &g.CostSource, &g.Calls, &g.Errors, &g.Input, &g.Cache, &g.Output, &g.Gwy); err != nil {
				t.Fatal(err)
			}
			out[g.Path+"|"+g.Job+"|"+g.CostSource] = g
		}
		return out
	}
	for _, table := range []string{"api_llm_1m", "api_llm_1h"} {
		got := read(table)
		want := map[string]group{
			"/summarize||catalog":     {"/summarize", "", "catalog", 2, 1, 300, 2000, 50, 0},
			"/summarize||provider":    {"/summarize", "", "provider", 1, 0, 300, 1000, 70, 7_000_000},
			"|nightly_digest|catalog": {"", "nightly_digest", "catalog", 1, 0, 400, 1000, 80, 0},
		}
		if len(got) != len(want) {
			t.Fatalf("%s groups = %+v", table, got)
		}
		for k, w := range want {
			if got[k] != w {
				t.Errorf("%s %s = %+v, want %+v", table, k, got[k], w)
			}
		}
	}

	var p95, ttftP50 float64
	if err := conn.QueryRow(ctx, `
		SELECT toFloat64(quantilesTDigestMerge(0.5, 0.95, 0.99)(duration)[2]),
		       toFloat64(quantilesTDigestIfMerge(0.5, 0.95, 0.99)(ttft)[1])
		FROM api_llm_1h WHERE project_id = ?`, project).Scan(&p95, &ttftP50); err != nil {
		t.Fatal(err)
	}
	if p95 != 1000 || ttftP50 != 250 {
		t.Errorf("duration p95 = %v, ttft p50 = %v; want 1000, 250 (only streamed calls in ttft)", p95, ttftP50)
	}

	var consumers uint64
	var acmeCalls, acmeOutput uint64
	var acmeName string
	if err := conn.QueryRow(ctx, `
		SELECT uniqExact(consumer_id), sumIf(calls, consumer_id = 'acme'), sumIf(output_tokens, consumer_id = 'acme'),
		       anyLastIf(consumer_name, consumer_id = 'acme')
		FROM api_llm_consumer_1h WHERE project_id = ?`, project).Scan(&consumers, &acmeCalls, &acmeOutput, &acmeName); err != nil {
		t.Fatal(err)
	}
	// acme, globex and the unidentified job call.
	if consumers != 3 || acmeCalls != 2 || acmeOutput != 50 || acmeName != "acme Inc" {
		t.Errorf("consumer rollup = %d consumers, acme %d calls %d output %q", consumers, acmeCalls, acmeOutput, acmeName)
	}
}
