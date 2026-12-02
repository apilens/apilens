package alerts

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Review fixes of P9 (items 2, 4, 11).

func TestAIQueriesReadRollupsWithoutConsumerFilters(t *testing.T) {
	now := time.Date(2026, 12, 2, 10, 0, 30, 0, time.UTC)
	scope := queryScope{project: uuid.New(), app: uuid.New(), environment: "production", window: WindowAt(now, 600),
		filters: Filters{Endpoint: "POST /agent"}}
	for _, m := range []Metric{MetricAIErrorRate} {
		q, err := buildQuery(m, scope)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(q.sql, "FROM api_llm_1m WHERE") || !strings.Contains(q.sql, "bucket >= ?") {
			t.Errorf("%s without a consumer filter reads the minute rollup:\n%s", m, q.sql)
		}
	}
	if sp := aiSpendQuery(scope); !strings.Contains(sp.sql, "FROM api_llm_1m WHERE") || !strings.Contains(sp.sql, "cost_source = 'provider'") {
		t.Errorf("spend without a consumer filter reads the rollup:\n%s", sp.sql)
	}
	for _, f := range []Filters{{Consumer: "acme"}, {Group: "enterprise"}} {
		s := scope
		s.filters = f
		q, _ := buildQuery(MetricAIErrorRate, s)
		sp := aiSpendQuery(s)
		if !strings.Contains(q.sql, "FROM api_llm_calls WHERE") || !strings.Contains(sp.sql, "FROM api_llm_calls WHERE") {
			t.Errorf("a consumer or group filter reads the raw calls:\n%s\n%s", q.sql, sp.sql)
		}
		// Overrides match the answering model on every path, so the raw spend reads only that, as the rollup does.
		if strings.Contains(sp.sql, "request_model") {
			t.Errorf("raw spend reads request_model:\n%s", sp.sql)
		}
	}
	// Calls per request and TTFT (its count must be streamed calls only, which the rollup cannot give) read the raw calls.
	for _, m := range []Metric{MetricAICallsPerRequest, MetricAITTFTP95} {
		if q, _ := buildQuery(m, scope); !strings.Contains(q.sql, "FROM api_llm_calls WHERE") {
			t.Errorf("%s reads raw calls:\n%s", m, q.sql)
		}
	}
	if q, _ := buildQuery(MetricAITTFTP95, scope); !strings.Contains(q.sql, "count(ttft_ms)") {
		t.Errorf("ttft counts streamed calls:\n%s", q.sql)
	}
}

func TestAIQuerySettingsBounded(t *testing.T) {
	s := aiQuerySettings()
	if s["max_execution_time"] == nil || s["max_result_rows"] == nil || s["result_overflow_mode"] != "throw" {
		t.Fatalf("AI alert reads must be bounded and never cut short: %v", s)
	}
}

func TestAISpendNoDataWhenAllUnpriced(t *testing.T) {
	if v, ok := spendValue(5, 0, 5); ok || v != 0 {
		t.Fatalf("5 calls all unpriced = %v %v, want no data", v, ok)
	}
	if v, ok := spendValue(5, 2_500_000_000, 2); !ok || v != 2.5 {
		t.Fatalf("priced calls = %v %v", v, ok)
	}
	if v, ok := spendValue(0, 0, 0); !ok || v != 0 {
		t.Fatalf("no calls = %v %v, want 0", v, ok)
	}
}
