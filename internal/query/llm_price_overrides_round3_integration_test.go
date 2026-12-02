//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestSessionAndOverviewAgree (review round 3, item 3): calls price from the
// answering model on every surface, so a session's listed spend is the sum
// of its calls' costs, and an Azure-style deployment (asked for by its
// deployment name) costs the same in its call detail and in the overview.
func TestSessionAndOverviewAgree(t *testing.T) {
	e := newPriceEnv(t)
	at := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Minute)
	call := func(i int, provider, requested, answered string) pipeline.LlmCallRow {
		return pipeline.LlmCallRow{ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(i) * time.Second), TraceID: fmt.Sprintf("eeee%028d", i), SpanID: fmt.Sprintf("%016d", i),
			Attribution: "request", Method: "POST", Path: "/chat", ConversationID: "conv-agree", Provider: provider,
			RequestModel: requested, ResponseModel: answered, Operation: "chat", InputTokens: 1_000_000, Status: "ok", Attempt: 1, CaptureLayer: "L1"}
	}
	if err := pipeline.ClickHouseInserters(e.conn).LlmCalls(e.ctx, []pipeline.LlmCallRow{
		// Asked for gpt-4o, answered by a snapshot of gpt-4o-mini the catalog lacks.
		call(0, "openai", "gpt-4o", "gpt-4o-mini-2099-01-01"),
		// An Azure deployment, asked for by its deployment name.
		call(1, "azure", "prod-gpt4o-deployment", "gpt-4o"),
	}); err != nil {
		t.Fatal(err)
	}
	var ss struct {
		Sessions []struct {
			Key      string `json:"key"`
			CostNUSD uint64 `json:"cost_nusd"`
		} `json:"sessions"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/sessions?range=1h", uuid.Nil, nil, &ss), "sessions")
	if len(ss.Sessions) != 1 {
		t.Fatalf("sessions = %+v", ss)
	}
	var detail struct {
		Turns []struct {
			Steps []struct {
				Call struct {
					Provider string  `json:"provider"`
					CostNUSD *uint64 `json:"cost_nusd"`
				} `json:"call"`
			} `json:"steps"`
		} `json:"turns"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/sessions/"+ss.Sessions[0].Key, uuid.Nil, nil, &detail), "session")
	var sum uint64
	byProvider := map[string]uint64{}
	steps := 0
	for _, turn := range detail.Turns {
		for _, st := range turn.Steps {
			if st.Call.CostNUSD == nil {
				t.Fatalf("unpriced step %+v", st)
			}
			steps++
			sum += *st.Call.CostNUSD
			byProvider[st.Call.Provider] += *st.Call.CostNUSD
		}
	}
	if steps != 2 || sum != ss.Sessions[0].CostNUSD {
		t.Fatalf("session list spend %d, its %d calls add up to %d", ss.Sessions[0].CostNUSD, steps, sum)
	}
	var ov struct {
		Models []struct {
			Provider string `json:"provider"`
			CostNUSD uint64 `json:"cost_nusd"`
		} `json:"models"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/overview?range=1h", uuid.Nil, nil, &ov), "overview")
	found := false
	for _, m := range ov.Models {
		if m.Provider == "azure" {
			found = true
			if m.CostNUSD != byProvider["azure"] {
				t.Fatalf("azure deployment: overview %d, call detail %d", m.CostNUSD, byProvider["azure"])
			}
		}
	}
	if !found {
		t.Fatalf("overview models = %+v", ov.Models)
	}
}
