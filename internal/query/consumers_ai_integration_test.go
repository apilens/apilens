//go:build integration

package query_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestConsumersAISpend checks the AI spend on GET /api/v1/consumers: each
// listed consumer's priced LLM calls and every consumer's total, from the
// raw calls (a sub-hour range, or a route filter) and from the hourly rollup
// (7d), never another project's calls or calls without a consumer.
func TestConsumersAISpend(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	now := time.Now().UTC()
	// Inside the current hour and the last hour, so 1h (raw) and 7d (rollup) both see it.
	at := now.Truncate(time.Hour).Add(time.Minute)
	if now.Sub(at) > 50*time.Minute || now.Before(at) {
		at = now.Add(-2 * time.Minute)
	}
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "POST", Path: "/summarize", RawPath: "/summarize", StatusCode: 200, ConsumerID: "acme", ConsumerName: "Acme", Sampled: true},
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: 200, ConsumerID: "globex", ConsumerName: "Globex", Sampled: true},
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: 200, ConsumerID: "initech", Sampled: true},
	}); err != nil {
		t.Fatal(err)
	}
	gw := uint64(500_000)
	call := func(consumer, path, provider, model string, in, out uint64, cost *uint64) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			Attribution: "request", Method: "POST", Path: path, ConsumerID: consumer, Provider: provider, RequestModel: model,
			Operation: "chat", InputTokens: in, OutputTokens: out, ProviderCostNUSD: cost, Status: "ok", Attempt: 1}
	}
	other := call("acme", "/summarize", "openai", "gpt-4o", 1000, 0, nil)
	other.ProjectID, other.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{
		// claude-sonnet-4-5: $3 in, $15 out per M. 1M in + 100k out = $3 + $1.50.
		call("acme", "/summarize", "anthropic", "claude-sonnet-4-5", 1_000_000, 0, nil),
		call("acme", "/summarize", "anthropic", "claude-sonnet-4-5", 0, 100_000, nil),
		call("globex", "/orders", "openrouter", "x/y", 10, 5, &gw),
		call("globex", "/orders", "openai", "nobody-knows-this-model", 10, 5, nil),
		call("", "/orders", "anthropic", "claude-sonnet-4-5", 1_000_000, 0, nil), // no consumer: not in consumers' spend
		other,
	}); err != nil {
		t.Fatal(err)
	}

	type spend struct {
		Calls         uint64 `json:"calls"`
		CostNUSD      uint64 `json:"cost_nusd"`
		UnpricedCalls uint64 `json:"unpriced_calls"`
	}
	type list struct {
		AITotals  *spend `json:"ai_totals"`
		Consumers []struct {
			ConsumerID string `json:"consumer_id"`
			AI         *struct {
				Calls         uint64 `json:"calls"`
				CostNUSD      uint64 `json:"cost_nusd"`
				UnpricedCalls uint64 `json:"unpriced_calls"`
				InputTokens   uint64 `json:"input_tokens"`
			} `json:"ai"`
		} `json:"consumers"`
	}
	check := func(query string) list {
		t.Helper()
		var l list
		if code := get(mine.ReadKey, "/api/v1/consumers?"+query, &l); code != http.StatusOK {
			t.Fatalf("%s: status %d", query, code)
		}
		return l
	}
	for _, q := range []string{"range=1h", "range=7d"} {
		l := check(q)
		if l.AITotals == nil || l.AITotals.Calls != 4 || l.AITotals.CostNUSD != 4_500_000_000+500_000 || l.AITotals.UnpricedCalls != 1 {
			t.Fatalf("%s: totals = %+v", q, l.AITotals)
		}
		by := map[string]int{}
		for i, c := range l.Consumers {
			by[c.ConsumerID] = i
		}
		acme, globex, initech := l.Consumers[by["acme"]], l.Consumers[by["globex"]], l.Consumers[by["initech"]]
		if acme.AI == nil || acme.AI.Calls != 2 || acme.AI.CostNUSD != 4_500_000_000 || acme.AI.InputTokens != 1_000_000 {
			t.Fatalf("%s: acme = %+v", q, acme.AI)
		}
		if globex.AI == nil || globex.AI.Calls != 2 || globex.AI.CostNUSD != 500_000 || globex.AI.UnpricedCalls != 1 {
			t.Fatalf("%s: globex = %+v", q, globex.AI)
		}
		if initech.AI != nil {
			t.Fatalf("%s: initech made no AI calls, got %+v", q, initech.AI)
		}
	}
	// A route filter reads the raw calls with it.
	if l := check("range=7d&path=/orders"); l.AITotals == nil || l.AITotals.Calls != 2 {
		t.Fatalf("path filter: totals = %+v", l.AITotals)
	}
	// Another project sees only its own (no consumers' AI here: its call has no request rows, but totals count calls).
	var theirsList list
	if code := get(theirs.ReadKey, "/api/v1/consumers?range=1h", &theirsList); code != http.StatusOK || theirsList.AITotals == nil || theirsList.AITotals.Calls != 1 {
		t.Fatalf("theirs = %d %+v", code, theirsList.AITotals)
	}
}
