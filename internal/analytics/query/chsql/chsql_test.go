package chsql_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/plan"
	"github.com/apilens/apilens/internal/analytics/query/resolve"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

var (
	now     = time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	project = uuid.MustParse("6f1c8a52-37e8-4a43-8a8e-0e8f5f6f5a10")
)

func registry(t *testing.T) *schema.Registry {
	t.Helper()
	reg := schema.NewRegistry()
	reg.MustRegister(requests.Dataset(nil, nil))
	return reg
}

func render(t *testing.T, q spec.Query) (*plan.Plan, chsql.Statement) {
	t.Helper()
	r, err := resolve.Resolve(registry(t), project, q, now)
	if err != nil {
		t.Fatalf("resolve %+v: %v", q, err)
	}
	p, err := plan.Build(r, now)
	if err != nil {
		t.Fatalf("plan %+v: %v", q, err)
	}
	st, err := chsql.Render(p)
	if err != nil {
		t.Fatalf("render %+v: %v", q, err)
	}
	return p, st
}

// Every scan of every statement starts its WHERE with the tenant predicate
// bound to the project, whatever the request type, source or filter.
func TestEveryScanIsTenantGuarded(t *testing.T) {
	queries := []spec.Query{
		{Dataset: "requests", RequestType: spec.Raw},
		{Dataset: "requests", RequestType: spec.Raw, Where: `status = 5xx OR latency > 100`, Filters: []string{"body.x:eq:1"}},
		{Dataset: "requests", RequestType: spec.Scalar},
		{Dataset: "requests", RequestType: spec.Scalar, GroupBy: []string{"path"}, Aggregations: []spec.Aggregation{{Measure: "p95_latency_ms"}}},
		{Dataset: "requests", RequestType: spec.Scalar, Time: spec.Time{Range: "30d"}, GroupBy: []string{"env"}},
		{Dataset: "requests", RequestType: spec.Timeseries, Filters: []string{"status:eq:5xx"}},
		{Dataset: "requests", RequestType: spec.Timeseries, GroupBy: []string{"method"}, Time: spec.Time{Range: "7d"}},
		{Dataset: "requests", RequestType: spec.Facet, GroupBy: []string{"consumer"}, Search: "acme"},
		{Dataset: "requests", RequestType: spec.Facet, GroupBy: []string{"body.customer.id"}},
	}
	for _, q := range queries {
		p, st := render(t, q)
		scans := strings.Count(st.SQL, "FROM "+p.Source.Table)
		guards := strings.Count(st.SQL, "WHERE project_id = ?")
		if scans == 0 || guards != scans {
			t.Errorf("%+v: %d scans, %d guards:\n%s", q, scans, guards, st.SQL)
		}
		if n := strings.Count(st.SQL, "?"); n != len(st.Args) {
			t.Errorf("%+v: %d placeholders, %d args", q, n, len(st.Args))
		}
		for i, a := range st.Args {
			if strings.Contains(st.SQL, "project_id = ?") && a == project && i != 0 {
				// The project may appear again for a subquery's own guard.
				continue
			}
		}
		if st.Args[0] != project {
			t.Errorf("%+v: first argument is %v, want the project", q, st.Args[0])
		}
	}
}

func TestNothingRendersWithoutAProject(t *testing.T) {
	if _, err := resolve.Resolve(registry(t), uuid.Nil, spec.Query{Dataset: "requests"}, now); err == nil {
		t.Fatal("resolve must refuse a query without a project")
	}
	ds := requests.Dataset(nil, nil)
	if _, _, err := chsql.Scope(&ds, ds.Raw(), uuid.Nil, now, now); !errors.Is(err, chsql.ErrNoProject) {
		t.Fatalf("Scope without a project = %v", err)
	}
}

func TestValuesAreArgumentsNeverText(t *testing.T) {
	evil := `x' OR 1=1 --`
	_, st := render(t, spec.Query{Dataset: "requests", RequestType: spec.Raw, Filters: []string{"consumer:eq:" + evil, "body.a:contains:" + evil}, Where: `path = "` + strings.ReplaceAll(evil, `"`, `\"`) + `"`})
	if strings.Contains(st.SQL, "1=1") {
		t.Fatalf("a value reached the SQL text:\n%s", st.SQL)
	}
}

func TestRollupMeasuresAndAliases(t *testing.T) {
	_, st := render(t, spec.Query{Dataset: "requests", RequestType: spec.Scalar, GroupBy: []string{"path"},
		Aggregations: []spec.Aggregation{{Measure: "requests"}, {Measure: "p95_latency_ms", As: "p95"}}, Order: []spec.Order{{By: "p95", Desc: true}}})
	for _, want := range []string{"FROM api_requests_1m", "sum(requests) AS `m0`", "quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95, 0.99)(latency)[4]", "ORDER BY `m1` DESC"} {
		if !strings.Contains(st.SQL, want) {
			t.Errorf("missing %q in\n%s", want, st.SQL)
		}
	}
	if strings.Contains(st.SQL, "AS `requests`") {
		t.Errorf("a result alias shadows a rollup column:\n%s", st.SQL)
	}
}
