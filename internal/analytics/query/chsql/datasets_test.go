package chsql_test

import (
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
	"github.com/apilens/apilens/internal/analytics/query/datasets/logs"
	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/datasets/rum"
	"github.com/apilens/apilens/internal/analytics/query/datasets/spans"
	"github.com/apilens/apilens/internal/analytics/query/plan"
	"github.com/apilens/apilens/internal/analytics/query/resolve"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

// signals is a registry of every core dataset.
func signals(t *testing.T) *schema.Registry {
	t.Helper()
	reg := schema.NewRegistry()
	for _, d := range []schema.Dataset{requests.Dataset(nil, nil), logs.Dataset(nil), spans.Dataset(nil), rum.Dataset(nil)} {
		reg.MustRegister(d)
	}
	return reg
}

func renderIn(t *testing.T, reg *schema.Registry, q spec.Query) (*plan.Plan, chsql.Statement) {
	t.Helper()
	r, err := resolve.Resolve(reg, project, q, now)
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

// sample is a value a condition with op on f takes.
func sample(f *schema.Field, op schema.Op) string {
	switch op {
	case schema.OpExists:
		return ""
	case schema.OpBetween:
		return "1-5"
	case schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte:
		return "3"
	}
	switch f.Match {
	case schema.MatchUUID:
		return "6f1c8a52-37e8-4a43-8a8e-0e8f5f6f5a10"
	case schema.MatchStatus:
		return "5xx"
	case schema.MatchLevel:
		return "error"
	case schema.MatchBool:
		return "true"
	}
	if len(f.Enum) > 0 {
		return f.Enum[0]
	}
	return "x"
}

var where = map[schema.Op]string{
	schema.OpEq: "=", schema.OpNeq: "!=", schema.OpContains: "CONTAINS", schema.OpNContains: "NOT CONTAINS",
	schema.OpGt: ">", schema.OpGte: ">=", schema.OpLt: "<", schema.OpLte: "<=",
}

func condition(f *schema.Field, op schema.Op) string {
	v := sample(f, op)
	switch op {
	case schema.OpExists:
		return f.Key + " EXISTS"
	case schema.OpBetween:
		return f.Key + ` BETWEEN 1 AND 5`
	}
	return f.Key + " " + where[op] + ` "` + v + `"`
}

// Every field of every signal dataset renders every operator it takes, and
// every selectable, groupable and facet field and every measure renders, with
// one argument per placeholder and the project first: a declaration that
// cannot print fails here, not in production.
func TestEverySignalDatasetRenders(t *testing.T) {
	reg := signals(t)
	for _, d := range reg.List() {
		fields := append([]schema.Field{}, d.Fields...)
		if f, ok := d.Field("attr.tenant.id"); ok {
			fields = append(fields, *f)
		}
		check := func(what string, q spec.Query) {
			t.Helper()
			q.Dataset = d.Name
			p, st := renderIn(t, reg, q)
			if n := strings.Count(st.SQL, "?"); n != len(st.Args) {
				t.Errorf("%s %s: %d placeholders, %d args:\n%s", d.Name, what, n, len(st.Args), st.SQL)
			}
			if st.Args[0] != project || strings.Count(st.SQL, "FROM "+p.Source.Table) != strings.Count(st.SQL, "WHERE project_id = ?") {
				t.Errorf("%s %s: not tenant-guarded:\n%s", d.Name, what, st.SQL)
			}
		}
		for i := range fields {
			f := &fields[i]
			for _, op := range f.Ops {
				check(f.Key+" "+string(op), spec.Query{RequestType: spec.Scalar, Where: condition(f, op)})
			}
			if f.Select != "" {
				check("select "+f.Key, spec.Query{RequestType: spec.Raw, Select: []string{f.Key}})
			}
			if f.Group != "" {
				check("group "+f.Key, spec.Query{RequestType: spec.Timeseries, GroupBy: []string{f.Key}})
			}
			if f.Facet != nil {
				check("facet "+f.Key, spec.Query{RequestType: spec.Facet, GroupBy: []string{f.Key}, Search: "a"})
			}
		}
		for _, m := range d.Measures {
			check("measure "+m.Key, spec.Query{RequestType: spec.Scalar, Aggregations: []spec.Aggregation{{Measure: m.Key}}})
		}
		check("default raw read", spec.Query{RequestType: spec.Raw, Where: d.Implicit + ` CONTAINS "a"`})
	}
}

// An attribute condition reads attributes for text and attr_number for
// numbers, with the key a bound argument, under every dataset.
func TestAttributeConditionsFollowTheConvention(t *testing.T) {
	reg := signals(t)
	for _, name := range []string{"requests", "logs", "spans", "rum"} {
		_, st := renderIn(t, reg, spec.Query{Dataset: name, RequestType: spec.Raw, Select: []string{"attr.tenant"},
			Where: `attr.tenant = "acme" AND attr.amount >= 10 AND attr.amount BETWEEN -5 AND 5 AND attr.x EXISTS`})
		for _, want := range []string{
			"attributes['tenant'] AS `f0`",
			"(mapContains(attributes, ?) AND attributes[?] = ?)",
			"(mapContains(attr_number, ?) AND attr_number[?] >= ?)",
			"(mapContains(attr_number, ?) AND attr_number[?] BETWEEN ? AND ?)",
			"mapContains(attributes, ?)",
		} {
			if !strings.Contains(st.SQL, want) {
				t.Errorf("%s: missing %q in\n%s", name, want, st.SQL)
			}
		}
		if n := strings.Count(st.SQL, "?"); n != len(st.Args) {
			t.Errorf("%s: %d placeholders, %d args", name, n, len(st.Args))
		}
	}
}

// A key that could break out of the quoted expression is not an attribute.
func TestUnsafeAttributeKeysAreRefused(t *testing.T) {
	reg := signals(t)
	for _, q := range []spec.Query{
		{Dataset: "logs", RequestType: spec.Raw, Select: []string{"attr.a']) OR 1=1 --"}},
		{Dataset: "logs", RequestType: spec.Scalar, GroupBy: []string{`attr.a\'b`}},
		{Dataset: "logs", RequestType: spec.Facet, GroupBy: []string{"attr." + strings.Repeat("k", schema.MaxAttrKey+1)}},
	} {
		if _, err := resolve.Resolve(reg, project, q, now); err == nil {
			t.Errorf("%+v resolved", q)
		}
	}
}

// Sampled datasets count weights: facets sum sampling_weight, the default
// aggregation is the weighted count, and the spans measures are the trace
// pages' estimators.
func TestSampledDatasetsCountWeights(t *testing.T) {
	reg := signals(t)
	for _, name := range []string{"spans", "rum"} {
		_, st := renderIn(t, reg, spec.Query{Dataset: name, RequestType: spec.Facet, GroupBy: []string{"env"}})
		if !strings.Contains(st.SQL, "sum(sampling_weight) AS count") {
			t.Errorf("%s facet counts rows:\n%s", name, st.SQL)
		}
		_, st = renderIn(t, reg, spec.Query{Dataset: name, RequestType: spec.Scalar})
		if !strings.Contains(st.SQL, "sum(sampling_weight) AS `m0`") {
			t.Errorf("%s default measure is not the weighted count:\n%s", name, st.SQL)
		}
	}
	_, st := renderIn(t, reg, spec.Query{Dataset: "logs", RequestType: spec.Facet, GroupBy: []string{"level"}})
	if !strings.Contains(st.SQL, "count() AS count") {
		t.Errorf("logs facet:\n%s", st.SQL)
	}
	_, st = renderIn(t, reg, spec.Query{Dataset: "spans", RequestType: spec.Scalar, Aggregations: []spec.Aggregation{{Measure: "p95_duration_ms"}}})
	if !strings.Contains(st.SQL, "toFloat64("+spans.Quantiles+"[2])") {
		t.Errorf("spans p95:\n%s", st.SQL)
	}
}

// Raw pages key on the time at the cursor's millisecond and a string id.
func TestSignalDatasetsPageByKeyset(t *testing.T) {
	reg := signals(t)
	for name, want := range map[string]string{
		"logs":  "(timestamp, toString(log_id)) < (fromUnixTimestamp64Milli(?, 'UTC'), ?) ORDER BY timestamp DESC, toString(log_id) DESC",
		"spans": "(toDateTime64(timestamp, 3), span_id) < (fromUnixTimestamp64Milli(?, 'UTC'), ?) ORDER BY toDateTime64(timestamp, 3) DESC, span_id DESC",
		"rum":   "(timestamp, event_id) < (fromUnixTimestamp64Milli(?, 'UTC'), ?) ORDER BY timestamp DESC, event_id DESC",
	} {
		cursor := resolve.EncodeCursor(resolve.Cursor{Ms: 1, Trace: "x"}, project)
		_, st := renderIn(t, reg, spec.Query{Dataset: name, RequestType: spec.Raw, Cursor: cursor})
		if !strings.Contains(st.SQL, want) {
			t.Errorf("%s: missing %q in\n%s", name, want, st.SQL)
		}
	}
}
