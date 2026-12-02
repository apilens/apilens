package alerts

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestBuildAIQuery(t *testing.T) {
	now := time.Date(2026, 12, 2, 10, 0, 30, 0, time.UTC)
	scope := queryScope{project: uuid.New(), app: uuid.New(), environment: "production", window: WindowAt(now, 600),
		filters: Filters{Endpoint: "post /agent", Consumer: "acme", Group: "enterprise"}}
	for _, tt := range []struct {
		m    Metric
		want string
	}{
		{MetricAIErrorRate, "SELECT count(), if(count() = 0, nan, countIf(status = 'error') / count()) FROM api_llm_calls WHERE "},
		{MetricAITTFTP95, "SELECT count(ttft_ms), if(count(ttft_ms) = 0, nan, toFloat64(quantileTDigest(0.95)(ttft_ms))) FROM api_llm_calls WHERE "},
		{MetricAICallsPerRequest, "SELECT toUInt64(sum(calls)), toFloat64(max(calls)) FROM (SELECT uniqExact("},
	} {
		q, err := buildQuery(tt.m, scope)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(q.sql, tt.want) {
			t.Errorf("%s:\n%s", tt.m, q.sql)
		}
		for _, clause := range []string{"method = ?", "path = ?", "consumer_id = ?", "consumer_group = ?", "timestamp >= ?", "timestamp < ?"} {
			if !strings.Contains(q.sql, clause) {
				t.Errorf("%s misses %q", tt.m, clause)
			}
		}
		want := []any{scope.project, scope.app, "production", scope.window.Start, scope.window.End, "POST", "/agent", "acme", "enterprise"}
		if len(q.args) != len(want) {
			t.Fatalf("%s args = %v", tt.m, q.args)
		}
		for i := range want {
			if q.args[i] != want[i] {
				t.Errorf("%s args[%d] = %v, want %v", tt.m, i, q.args[i], want[i])
			}
		}
	}
	q, _ := buildQuery(MetricAICallsPerRequest, scope)
	if !strings.Contains(q.sql, "attribution = 'request' AND trace_id != '' GROUP BY app_id, trace_id, method, path") {
		t.Errorf("calls per request groups by request:\n%s", q.sql)
	}
	if _, err := buildQuery(MetricAISpendUSD, scope); err == nil {
		t.Error("spend is priced per group, not by one query")
	}
	sp := aiSpendQuery(scope)
	if !strings.Contains(sp.sql, "GROUP BY provider, model, operation, pricing_tier, service_tier, unit_kind, reported, day") ||
		!strings.Contains(sp.sql, "toDate(timestamp) AS day") {
		t.Errorf("spend groups by price key and day:\n%s", sp.sql)
	}
	unfiltered := scope
	unfiltered.filters = Filters{}
	if q, _ := buildQuery(MetricAIErrorRate, unfiltered); len(q.args) != 5 || strings.Contains(q.sql, "consumer_id") {
		t.Errorf("no filters: %s %v", q.sql, q.args)
	}
}

func TestAIMetricsFormat(t *testing.T) {
	v := func(x float64) *float64 { return &x }
	for _, tt := range []struct {
		m    Metric
		v    *float64
		want string
	}{
		{MetricAISpendUSD, v(12.3456), "$12.35"},
		{MetricAICallsPerRequest, v(501), "501"},
		{MetricAIErrorRate, v(0.125), "12.5%"},
		{MetricAITTFTP95, v(812.34), "812.3 ms"},
		{MetricAITTFTP95, nil, "no data"},
	} {
		if got := FormatValue(tt.m, tt.v); got != tt.want {
			t.Errorf("FormatValue(%s) = %q, want %q", tt.m, got, tt.want)
		}
	}
	for _, m := range AIMetrics {
		if !m.IsAI() || m.IsResource() || m.Label() == string(m) {
			t.Errorf("%s: IsAI %v IsResource %v label %q", m, m.IsAI(), m.IsResource(), m.Label())
		}
	}
}
