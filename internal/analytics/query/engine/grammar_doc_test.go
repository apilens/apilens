package engine

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/spec"
)

// The examples of the Query grammar docs page
// (apps/docs/content/(docs)/(api)/query/query-grammar.mdx) resolve as the
// page says. Change the page and this test together.
func TestQueryGrammarDocExamples(t *testing.T) {
	valid := []spec.Query{
		{Filters: []string{"env:eq:production", "status:eq:5xx", "status:eq:429"}, Where: `path CONTAINS "/checkout" OR latency >= 1000`},
		{Filters: []string{"path:contains:/a:b", "body.delta:between:-5..5", "latency:between:100-500"}},
		{Filters: []string{"status:eq:500", "status:eq:503", "method:neq:GET", "latency:gt:200"}},
		{Where: `a = 1 OR b = 2 c = 3`, Filters: nil},
		{Where: `status = 5xx`}, {Where: `method != "GET"`}, {Where: `latency >= 500`}, {Where: `latency > 500`},
		{Where: `path CONTAINS checkout`}, {Where: `consumer NOT CONTAINS bot`}, {Where: `env IN (prod, staging)`},
		{Where: `consumer NOT IN (bot, test)`}, {Where: `latency BETWEEN 100 AND 500`}, {Where: `body.coupon EXISTS`},
		{Where: `checkout status = 5xx`}, {Where: `path = /orders/{id}`}, {Where: `path = "/search?q=a b"`},
		{Where: `consumer = 'Acme "EU" Ltd'`}, {Where: `consumer = "Acme \"EU\" Ltd"`}, {Where: `status = "404,5xx"`},
		{Where: `level = error`}, {Where: `consumer EXISTS`}, {Where: `NOT a = 1 OR b = 2`},
	}
	e := newEngine()
	for _, q := range valid {
		q.Dataset, q.RequestType = "requests", spec.Scalar
		// a, b and c stand for any fields on the page; use real ones.
		q.Where = strings.NewReplacer("a = 1", "method = GET", "b = 2", "env = prod", "c = 3", "status = 5xx").Replace(q.Where)
		if _, err := e.Validate(context.Background(), Request{Project: uuid.New(), Query: q}, false); err != nil {
			t.Errorf("%+v: %v", q, err)
		}
	}
	wantErr := map[string]spec.Query{
		"where: position 11: missing )":                                  {Where: `(env = prod`},
		`where: unknown field "duraton" (did you mean "latency"?)`:       {Where: `duraton > 5`},
		`filters: filter field method takes eq, neq, not "contains"`:     {Filters: []string{"method:contains:GET"}},
		`filters: "9xx" is not a status code (100-599), class (1xx-5xx)`: {Filters: []string{"status:eq:9xx"}},
	}
	for want, q := range wantErr {
		q.Dataset, q.RequestType = "requests", spec.Scalar
		_, err := e.Validate(context.Background(), Request{Project: uuid.New(), Query: q}, false)
		if err == nil || !strings.HasPrefix(err.Error(), strings.TrimSuffix(want, ")")) && !strings.Contains(err.Error(), want) {
			t.Errorf("%+v: err = %v, want %q", q, err, want)
		}
	}
}
