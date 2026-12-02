//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

// TestProviderErrorsAgreeRawAndRollup (pre-merge follow-up, item 1): failed
// calls with no usage that the provider answered with its own error code
// (a Bedrock throttle, a Gemini RESOURCE_EXHAUSTED, an Azure missing
// deployment) cost $0 and are not unpriced on every path: the overview
// (rollup), a session's spend and the spend alert's raw read; a client-side
// failure (timeout) stays unpriced where the raw calls can tell.
func TestProviderErrorsAgreeRawAndRollup(t *testing.T) {
	e := newPriceEnv(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Minute)
	var rows []pipeline.LlmCallRow
	for i, c := range []struct{ provider, model, errType string }{
		{"bedrock", "anthropic.claude-3-5-haiku-20241022-v1:0", "ThrottlingException"},
		{"bedrock", "anthropic.claude-3-5-haiku-20241022-v1:0", "modelStreamErrorException"},
		{"gemini", "gemini-2.5-flash", "RESOURCE_EXHAUSTED"},
		{"azure", "gpt-4o", "DeploymentNotFound"},
	} {
		rows = append(rows, pipeline.LlmCallRow{ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(i) * time.Second), TraceID: fmt.Sprintf("ffff%028d", i), SpanID: fmt.Sprintf("%016d", i),
			Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", ConversationID: "conv-errors",
			Provider: c.provider, RequestModel: c.model, Operation: "chat", Status: "error", ErrorType: c.errType, Attempt: 1, CaptureLayer: "L1"})
	}
	if err := pipeline.ClickHouseInserters(e.conn).LlmCalls(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	var ov overviewOut
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/overview?range=1h", uuid.Nil, nil, &ov), "overview")
	if ov.Totals.Calls != 4 || ov.Totals.CostNUSD != 0 || ov.Totals.UnpricedCalls != 0 {
		t.Fatalf("overview (rollup) = %+v, want 4 calls at $0, none unpriced", ov.Totals)
	}
	var ss struct {
		Sessions []struct {
			Calls         uint64 `json:"calls"`
			CostNUSD      uint64 `json:"cost_nusd"`
			UnpricedCalls uint64 `json:"unpriced_calls"`
		} `json:"sessions"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/sessions?range=1h", uuid.Nil, nil, &ss), "sessions")
	if len(ss.Sessions) != 1 || ss.Sessions[0].Calls != 4 || ss.Sessions[0].UnpricedCalls != 0 {
		t.Fatalf("session (raw calls) = %+v, want 4 calls, none unpriced", ss.Sessions)
	}
	ev := alerts.NewEvaluator(e.conn, e.pool, testutil.Logger(t), nil)
	for name, f := range map[string]alerts.Filters{"rollup": {}, "raw": {Consumer: "acme"}} {
		res, err := ev.Evaluate(e.ctx, alerts.Rule{ID: uuid.New(), ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Metric: alerts.MetricAISpendUSD, Condition: alerts.ConditionGTE, WindowS: 600, Filters: f}, at.Add(5*time.Minute))
		if err != nil {
			t.Fatal(err)
		}
		if res.Value == nil || *res.Value != 0 || res.Unpriced != 0 {
			t.Fatalf("alert over the %s = %v (%d unpriced), want $0 and none unpriced", name, res.Value, res.Unpriced)
		}
	}

	// A client-side timeout (Python's socket timeout) with no usage: unpriced in the session's raw read.
	if err := pipeline.ClickHouseInserters(e.conn).LlmCalls(e.ctx, []pipeline.LlmCallRow{{ProjectID: e.seed.ProjectID, AppID: e.seed.AppID,
		Environment: "production", Timestamp: at.Add(10 * time.Second), TraceID: "ffff0000000000000000000000000009", SpanID: "0000000000000009",
		Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", ConversationID: "conv-errors", Provider: "openai",
		RequestModel: "gpt-4o", Operation: "chat", Status: "error", ErrorType: "timeout", Attempt: 1, CaptureLayer: "L1"}}); err != nil {
		t.Fatal(err)
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/sessions?range=1h", uuid.Nil, nil, &ss), "sessions")
	if len(ss.Sessions) != 1 || ss.Sessions[0].UnpricedCalls != 1 {
		t.Fatalf("session with a client-side timeout = %+v, want 1 unpriced", ss.Sessions)
	}
}
