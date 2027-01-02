package filter_test

import (
	"reflect"
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/schema"
)

var ds = requests.Dataset(nil, nil)

func TestParseConditionsGroupsAsExplore(t *testing.T) {
	got, err := filter.ParseConditions([]string{"status:eq:4xx", "method:neq:get", "status:eq:500", "latency:gt:10", "path:contains:pay"}, &ds)
	if err != nil {
		t.Fatal(err)
	}
	want := filter.And{Terms: []filter.Expr{
		filter.Cond{Field: "method", Op: schema.OpNeq, Values: []string{"get"}},
		filter.Cond{Field: "latency", Op: schema.OpGte, Values: []string{"10"}},
		filter.Or{Terms: []filter.Expr{
			filter.Cond{Field: "status", Op: schema.OpEq, Values: []string{"4xx"}},
			filter.Cond{Field: "status", Op: schema.OpEq, Values: []string{"500"}},
		}},
		filter.Or{Terms: []filter.Expr{filter.Cond{Field: "path", Op: schema.OpContains, Values: []string{"pay"}}}},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %#v\nwant %#v", got, want)
	}
}

func TestLegacyGtMeansAtLeast(t *testing.T) {
	c, err := filter.ParseCondition("latency:gt:500", &ds)
	if err != nil || c.Op != schema.OpGte {
		t.Fatalf("latency:gt:500 = %+v, %v; want gte", c, err)
	}
	c, err = filter.ParseCondition("body.Customer.Id:eq:A:1", &ds)
	if err != nil || c.Field != "body.Customer.Id" || c.Value() != "A:1" {
		t.Fatalf("extracted field = %+v, %v; want its case and the colon kept", c, err)
	}
}

func TestParseWhere(t *testing.T) {
	cases := map[string]filter.Expr{
		`status = "5xx" OR latency >= 1000`: filter.Or{Terms: []filter.Expr{
			filter.Cond{Field: "status", Op: schema.OpEq, Values: []string{"5xx"}},
			filter.Cond{Field: "latency", Op: schema.OpGte, Values: []string{"1000"}},
		}},
		`path contains checkout and not consumer in ("bot", 'test')`: filter.And{Terms: []filter.Expr{
			filter.Cond{Field: "path", Op: schema.OpContains, Values: []string{"checkout"}},
			filter.Not{Term: filter.Or{Terms: []filter.Expr{
				filter.Cond{Field: "consumer", Op: schema.OpEq, Values: []string{"bot"}},
				filter.Cond{Field: "consumer", Op: schema.OpEq, Values: []string{"test"}},
			}}},
		}},
		`latency between 100 and 500 body.coupon exists`: filter.And{Terms: []filter.Expr{
			filter.Cond{Field: "latency", Op: schema.OpBetween, Values: []string{"100", "500"}},
			filter.Cond{Field: "body.coupon", Op: schema.OpExists},
		}},
		`(env = prod OR env = staging) /orders`: filter.And{Terms: []filter.Expr{
			filter.Or{Terms: []filter.Expr{
				filter.Cond{Field: "env", Op: schema.OpEq, Values: []string{"prod"}},
				filter.Cond{Field: "env", Op: schema.OpEq, Values: []string{"staging"}},
			}},
			filter.Search{Text: "/orders"},
		}},
		`consumer not contains bot`:   filter.Cond{Field: "consumer", Op: schema.OpNContains, Values: []string{"bot"}},
		`latency > 5`:                 filter.Cond{Field: "latency", Op: schema.OpGt, Values: []string{"5"}},
		`body.coupon not exists`:      filter.Not{Term: filter.Cond{Field: "body.coupon", Op: schema.OpExists}},
		`method != "GET"`:             filter.Cond{Field: "method", Op: schema.OpNeq, Values: []string{"GET"}},
		`path = "/a \"quoted\" path"`: filter.Cond{Field: "path", Op: schema.OpEq, Values: []string{`/a "quoted" path`}},
	}
	for in, want := range cases {
		got, err := filter.ParseWhere(in)
		if err != nil {
			t.Errorf("%s: %v", in, err)
			continue
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s:\ngot  %#v\nwant %#v", in, got, want)
		}
	}
}

func TestParseWhereRejects(t *testing.T) {
	for _, bad := range []string{
		`status =`, `(status = 5xx`, `status = 5xx)`, `latency between 1`, `consumer in (a b)`, `"unterminated`, `status ! 5`,
		`and`, `x in a`, strings.Repeat("(", 30) + "a = 1" + strings.Repeat(")", 30), strings.Repeat("a", filter.MaxWhere+1),
	} {
		if _, err := filter.ParseWhere(bad); err == nil {
			t.Errorf("%q: want an error", bad)
		}
	}
}

func TestPrintRoundTrips(t *testing.T) {
	for _, in := range []string{
		`status = "5xx" OR latency >= "1000"`,
		`path CONTAINS "checkout" AND NOT (consumer = "bot" OR consumer = "test")`,
		`latency BETWEEN "100" AND "500" AND body.coupon EXISTS`,
	} {
		e, err := filter.ParseWhere(in)
		if err != nil {
			t.Fatal(err)
		}
		again, err := filter.ParseWhere(filter.Print(e))
		if err != nil || !reflect.DeepEqual(e, again) {
			t.Errorf("%s printed as %s, which parses to %#v (%v)", in, filter.Print(e), again, err)
		}
	}
}

func TestEveryLegacyListRoundTripsThroughPrint(t *testing.T) {
	lists := [][]string{
		{"status:eq:4xx", "status:eq:500", "method:neq:get"},
		{"latency:between:10-200", "consumer:ncontains:bot", "path:contains:/a:b"},
		{"body.customer.id:eq:42", "query.page:gt:2", "level:eq:error"},
	}
	for _, l := range lists {
		e, err := filter.ParseConditions(l, &ds)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := filter.ParseWhere(filter.Print(e)); err != nil {
			t.Errorf("%v printed as %q does not parse: %v", l, filter.Print(e), err)
		}
	}
}

func TestWithoutDropsTheField(t *testing.T) {
	e, _ := filter.ParseConditions([]string{"status:eq:4xx", "status:eq:500", "method:eq:GET", "status:neq:404"}, &ds)
	got := filter.Without(e, "status")
	if f := filter.Fields(got); !reflect.DeepEqual(f, []string{"method"}) {
		t.Fatalf("fields left = %v, want [method]", f)
	}
}

// TestEmptyValue checks release and commit take an empty eq or neq value
// (requests without one), and every other field and operator refuses it.
func TestEmptyValue(t *testing.T) {
	for _, s := range []string{"release:eq:", "release:neq: ", "commit:eq:"} {
		c, err := filter.ParseCondition(s, &ds)
		if err != nil {
			t.Fatalf("%s: %v", s, err)
		}
		f, _ := ds.Field(c.Field)
		if c.Value() != "" || filter.Check(c, f) != nil {
			t.Fatalf("%s: %+v", s, c)
		}
	}
	for _, s := range []string{"release:contains:", "release:ncontains:", "path:eq:", "consumer:eq:", "env:neq:"} {
		if _, err := filter.ParseCondition(s, &ds); err == nil {
			t.Errorf("%s: want an error", s)
		}
	}
}
