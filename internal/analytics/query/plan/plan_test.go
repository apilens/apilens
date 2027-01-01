package plan_test

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/plan"
	"github.com/apilens/apilens/internal/analytics/query/resolve"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

var now = time.Date(2026, 12, 26, 12, 7, 30, 0, time.UTC)

func build(t *testing.T, q spec.Query) (*plan.Plan, error) {
	t.Helper()
	reg := schema.NewRegistry()
	reg.MustRegister(requests.Dataset(nil, nil))
	r, err := resolve.Resolve(reg, uuid.New(), q, now)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	return plan.Build(r, now)
}

// The planner reproduces the old per-handler sourceOf: the rollups unless a
// consumer or status filter needs raw rows, the 1h rollup for a week.
func TestSourceChoiceMatchesTheTrafficPage(t *testing.T) {
	ts := func(rng string, filters ...string) spec.Query {
		return spec.Query{Dataset: "requests", RequestType: spec.Timeseries, Time: spec.Time{Range: rng}, Filters: filters}
	}
	cases := []struct {
		q    spec.Query
		want string
	}{
		{ts("1h"), "api_requests_1m"},
		{ts("24h"), "api_requests_1m"},
		{ts("7d"), "api_requests_1h"},
		{ts("30d"), "api_requests_1h"},
		{ts("24h", "method:eq:GET", "path:eq:/orders/{id}", "env:eq:prod"), "api_requests_1m"},
		{ts("24h", "consumer:eq:acme"), "api_requests"},
		{ts("24h", "status:eq:5xx"), "api_requests"},
		{ts("24h", "path:eq:/orders/42"), "api_requests"},
		{ts("24h", "path:contains:orders"), "api_requests"},
		{spec.Query{Dataset: "requests", RequestType: spec.Scalar, Aggregations: []spec.Aggregation{{Measure: "consumers"}}}, "api_requests"},
		{spec.Query{Dataset: "requests", RequestType: spec.Scalar, GroupBy: []string{"status"}}, "api_requests"},
		{spec.Query{Dataset: "requests", RequestType: spec.Raw}, "api_requests"},
	}
	for _, c := range cases {
		p, err := build(t, c.q)
		if err != nil {
			t.Errorf("%+v: %v", c.q, err)
			continue
		}
		if p.Source.Table != c.want {
			t.Errorf("%+v read %s, want %s (%s)", c.q, p.Source.Table, c.want, p.Reason)
		}
	}
}

func TestRawReadsSpanAWeekAtMost(t *testing.T) {
	_, err := build(t, spec.Query{Dataset: "requests", RequestType: spec.Timeseries, Time: spec.Time{Range: "30d"}, Filters: []string{"consumer:eq:acme"}})
	if err == nil || !strings.Contains(err.Error(), "7 days") {
		t.Fatalf("30 days of raw rows = %v, want a 7-day error", err)
	}
}

func TestTimeseriesAlignsToItsStep(t *testing.T) {
	p, err := build(t, spec.Query{Dataset: "requests", RequestType: spec.Timeseries, Time: spec.Time{Range: "24h"}})
	if err != nil {
		t.Fatal(err)
	}
	if p.Step != 15*time.Minute || !p.From.Equal(p.From.Truncate(p.Step)) || !p.To.Equal(p.To.Truncate(p.Step)) || p.To.Before(now) {
		t.Fatalf("step %v, window %v to %v", p.Step, p.From, p.To)
	}
	p, err = build(t, spec.Query{Dataset: "requests", RequestType: spec.Timeseries, Time: spec.Time{Range: "7d"}, Step: "1h"})
	if err != nil || p.Source.Table != "api_requests_1h" || p.Step != time.Hour {
		t.Fatalf("7d at 1h read %s at %v (%v)", p.Source.Table, p.Step, err)
	}
}
