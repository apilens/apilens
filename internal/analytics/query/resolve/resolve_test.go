package resolve_test

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/resolve"
	"github.com/apilens/apilens/internal/analytics/query/schema"
	"github.com/apilens/apilens/internal/analytics/query/spec"
)

var now = time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)

func reg() *schema.Registry {
	r := schema.NewRegistry()
	r.MustRegister(requests.Dataset(nil, nil))
	return r
}

func TestErrorsNameTheKeyAndSuggest(t *testing.T) {
	cases := []struct {
		q          spec.Query
		path, hint string
	}{
		{spec.Query{Dataset: "requests", Filters: []string{"endpont:eq:/a"}}, "filters", "path"},
		{spec.Query{Dataset: "requests", Where: `duraton > 5`}, "where", "latency"},
		{spec.Query{Dataset: "requests", RequestType: spec.Scalar, Aggregations: []spec.Aggregation{{Measure: "p95"}}}, "aggregations[0].measure", "p95_latency_ms"},
		{spec.Query{Dataset: "requests", RequestType: spec.Scalar, GroupBy: []string{"envirnment"}}, "group_by[0]", "env"},
		{spec.Query{Dataset: "requests", RequestType: spec.Raw, Select: []string{"stauts"}}, "select[0]", "status"},
		{spec.Query{Dataset: "nope"}, "dataset", ""},
		{spec.Query{Dataset: "requests", Where: `method > 5`}, "where", ""},
		{spec.Query{Dataset: "requests", Filters: []string{"status:eq:9xx"}}, "filters", ""},
		{spec.Query{Dataset: "requests", Time: spec.Time{Range: "90d"}}, "time.range", ""},
		{spec.Query{Dataset: "requests", Having: []string{"requests > 5"}}, "having", ""},
	}
	for _, c := range cases {
		_, err := resolve.Resolve(reg(), uuid.New(), c.q, now)
		var se *spec.Error
		if !errors.As(err, &se) || se.Path != c.path || se.Suggestion != c.hint {
			t.Errorf("%+v: err = %#v; want path %q, suggestion %q", c.q, err, c.path, c.hint)
		}
	}
}

func TestBareTermsSearchTheImplicitField(t *testing.T) {
	r, err := resolve.Resolve(reg(), uuid.New(), spec.Query{Dataset: "requests", Where: `checkout`}, now)
	if err != nil {
		t.Fatal(err)
	}
	c, ok := r.Filter.Terms[0].(filter.Cond)
	if !ok || c.Field != "path" || c.Op != schema.OpContains {
		t.Fatalf("checkout resolved to %#v", r.Filter.Terms[0])
	}
}

func TestFacetsLeaveTheirOwnFieldOut(t *testing.T) {
	r, err := resolve.Resolve(reg(), uuid.New(), spec.Query{Dataset: "requests", RequestType: spec.Facet, GroupBy: []string{"status"},
		Filters: []string{"status:eq:5xx", "method:eq:GET"}}, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := filter.Fields(r.Filter); len(got) != 1 || got[0] != "method" {
		t.Fatalf("facet filter fields = %v, want [method]", got)
	}
}

func TestCursorsAreBoundToTheirProject(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	cur := resolve.EncodeCursor(resolve.Cursor{Ms: 1, Trace: "t"}, a)
	if _, err := resolve.Resolve(reg(), a, spec.Query{Dataset: "requests", RequestType: spec.Raw, Cursor: cur}, now); err != nil {
		t.Fatalf("own cursor: %v", err)
	}
	if _, err := resolve.Resolve(reg(), b, spec.Query{Dataset: "requests", RequestType: spec.Raw, Cursor: cur}, now); err == nil {
		t.Fatal("another project's cursor must be refused")
	}
}

func TestWindows(t *testing.T) {
	r, err := resolve.Resolve(reg(), uuid.New(), spec.Query{Dataset: "requests", Time: spec.Time{From: "2026-12-26T10:00:00Z", To: "2026-12-27T10:00:00Z"}}, now)
	if err != nil {
		t.Fatal(err)
	}
	if !r.To.Equal(now) {
		t.Fatalf("a window ending in the future must end now, ends %v", r.To)
	}
	if _, err := resolve.Resolve(reg(), uuid.New(), spec.Query{Dataset: "requests", Time: spec.Time{From: "2026-10-01T00:00:00Z"}}, now); err == nil {
		t.Fatal("a window over 31 days must be refused")
	}
	if _, err := resolve.Resolve(reg(), uuid.New(), spec.Query{Dataset: "requests", Filters: make([]string, 51)}, now); err == nil {
		t.Fatal("51 conditions must be refused")
	}
}
