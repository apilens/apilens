package alerts

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// TestBuildDependencyQuery checks the dependency metrics read the
// dependency rollup (never spans), fall back to the request rows' summary
// for a consumer or group filter, and bind the scope.
func TestBuildDependencyQuery(t *testing.T) {
	now := time.Date(2026, 12, 7, 10, 0, 30, 0, time.UTC)
	scope := queryScope{project: uuid.New(), app: uuid.New(), environment: "production", window: WindowAt(now, 600),
		filters: Filters{Endpoint: "get /orders/{id}"}}
	base := []any{scope.project, scope.app, "production", scope.window.Start, scope.window.End, "GET", "/orders/{id}"}
	same := func(t *testing.T, got, want []any) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("args = %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("args[%d] = %v, want %v", i, got[i], want[i])
			}
		}
	}
	const scopeSQL = "project_id = ? AND app_id = ? AND environment = ? AND bucket >= ? AND bucket < ? AND method = ? AND path = ?"

	for _, tt := range []struct {
		m    Metric
		want string
	}{
		{MetricDependencyP95, "SELECT toUInt64(sum(requests)), toFloat64(quantilesTDigestMerge(0.5, 0.95, 0.99)(request_ms)[2]) FROM api_deps_1m WHERE " + scopeSQL},
		{MetricDependencyErrorRate, "SELECT toUInt64(sum(calls)), if(sum(calls) = 0, nan, sum(errors) / sum(calls)) FROM api_deps_1m WHERE " + scopeSQL},
	} {
		q, err := buildQuery(tt.m, scope)
		if err != nil {
			t.Fatal(err)
		}
		if q.sql != tt.want {
			t.Errorf("%s:\n%s\nwant\n%s", tt.m, q.sql, tt.want)
		}
		same(t, q.args, base)
	}

	// DB time per request: the database time of the dependency rollup over
	// the requests of the request rollup, both bound to the same scope.
	q, err := buildQuery(MetricDBTimePerRequest, scope)
	if err != nil {
		t.Fatal(err)
	}
	want := "SELECT r.n, if(r.n = 0 OR d.n = 0, nan, d.db_ms / r.n) FROM " +
		"(SELECT toUInt64(sum(requests)) AS n FROM api_requests_1m WHERE " + scopeSQL + ") AS r, " +
		"(SELECT count() AS n, sumIf(total_ms, kind = 'db') AS db_ms FROM api_deps_1m WHERE " + scopeSQL + ") AS d"
	if q.sql != want {
		t.Errorf("db time:\n%s\nwant\n%s", q.sql, want)
	}
	same(t, q.args, append(append([]any{}, base...), base...))

	for _, m := range DependencyMetrics {
		for _, f := range []Filters{{}, {Endpoint: "/a"}, {Endpoint: "GET /a", Consumer: "alice"}, {Group: "partners"}} {
			s := scope
			s.filters = f
			q, err := buildQuery(m, s)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(q.sql, "api_spans") {
				t.Errorf("%s %+v reads spans, which are sampled:\n%s", m, f, q.sql)
			}
			if got := strings.Count(q.sql, "?"); got != len(q.args) {
				t.Errorf("%s %+v: %d placeholders, %d args\n%s", m, f, got, len(q.args), q.sql)
			}
			rollup := strings.Contains(q.sql, "FROM api_deps_1m ")
			raw := strings.Contains(q.sql, "FROM api_requests WHERE ")
			if rollup == f.byConsumer() || raw != f.byConsumer() {
				t.Errorf("%s %+v: rollup %v raw %v\n%s", m, f, rollup, raw, q.sql)
			}
		}
	}

	// A consumer or group filter reads the summary on the request rows.
	scope.filters = Filters{Endpoint: "GET /orders/{id}", Consumer: "alice", Group: "partners"}
	rawArgs := append(append([]any{}, base...), "alice", "partners")
	for _, tt := range []struct {
		m    Metric
		want string
	}{
		{MetricDependencyP95, "SELECT count(), if(count() = 0, nan, toFloat64(quantileTDigest(0.95)(ms))) FROM (SELECT arrayJoin(dep_total_ms) AS ms FROM api_requests WHERE "},
		{MetricDependencyErrorRate, "SELECT toUInt64(sum(arraySum(dep_calls))), if(sum(arraySum(dep_calls)) = 0, nan, sum(arraySum(dep_errors)) / sum(arraySum(dep_calls))) FROM api_requests WHERE "},
		{MetricDBTimePerRequest, "SELECT count(), if(count() = 0 OR countIf(notEmpty(dep_kinds)) = 0, nan, sum(arraySum(arrayFilter((ms, kind) -> kind = 'db', dep_total_ms, dep_kinds))) / count()) FROM api_requests WHERE "},
	} {
		q, err := buildQuery(tt.m, scope)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(q.sql, tt.want) {
			t.Errorf("%s raw:\n%s", tt.m, q.sql)
		}
		for _, clause := range []string{"timestamp >= ?", "timestamp < ?", "method = ?", "path = ?", "consumer_id = ?", "consumer_group = ?"} {
			if !strings.Contains(q.sql, clause) {
				t.Errorf("%s raw misses %q", tt.m, clause)
			}
		}
		same(t, q.args, rawArgs)
	}
}

func TestDependencyMetricsCatalogue(t *testing.T) {
	v := func(x float64) *float64 { return &x }
	for _, tt := range []struct {
		m    Metric
		v    *float64
		want string
	}{
		{MetricDependencyP95, v(812.34), "812.3 ms"},
		{MetricDependencyErrorRate, v(0.125), "12.5%"},
		{MetricDBTimePerRequest, v(41.26), "41.3 ms"},
		{MetricDBTimePerRequest, v(0), "0 ms"},
		{MetricDBTimePerRequest, nil, "no data"},
	} {
		if got := FormatValue(tt.m, tt.v); got != tt.want {
			t.Errorf("FormatValue(%s) = %q, want %q", tt.m, got, tt.want)
		}
	}
	for _, m := range DependencyMetrics {
		if !m.Valid() || !m.IsDependency() || m.IsAI() || m.IsResource() || m.IsGauge() || m.IsPercent() || m.Label() == string(m) {
			t.Errorf("%s: valid %v dependency %v ai %v resource %v label %q", m, m.Valid(), m.IsDependency(), m.IsAI(), m.IsResource(), m.Label())
		}
		// No dependency metric is a count: none is 0 over a window without data.
		if m.countLike() {
			t.Errorf("%s is count-like: it would read 0 without data", m)
		}
		if m.IsRate() != (m == MetricDependencyErrorRate) {
			t.Errorf("%s IsRate = %v", m, m.IsRate())
		}
	}
	for _, m := range Metrics {
		if m.IsDependency() != (m == MetricDependencyP95 || m == MetricDependencyErrorRate || m == MetricDBTimePerRequest) {
			t.Errorf("%s IsDependency = %v", m, m.IsDependency())
		}
	}
}
