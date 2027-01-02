package query

import (
	"fmt"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
	"github.com/apilens/apilens/internal/analytics/query/datasets/requests"
	"github.com/apilens/apilens/internal/analytics/query/filter"
	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Request log conditions (#1052): the repeatable `filter=field:op:value`
// parameter of the request log, its timeline, its facets and its exports,
// the same scheme the Explore URL carries. Each condition names a field of
// api_requests, an operator and a value:
//
//	path, url, consumer, consumer_group, ip, user_agent, trace_id, release, commit
//	                         eq, neq, contains, ncontains
//	method, app, env, level  eq, neq
//	status                   eq, neq (a code 404, a class 4xx or a range 500-503)
//	latency, request_size, response_size
//	                         gt (at least), lt (at most), between (a-b, inclusive)
//	db_ms, http_ms           gt (at least), lt (at most), between (a-b, inclusive):
//	                         the request's database or outbound HTTP time
//	payload                  contains
//	sampled                  eq (true or false)
//	body.<path>, response.<path>, query.<name>
//	                         eq, neq, contains, ncontains, gt, lt, between
//
// The last are the fields ingest extracts from each request (package
// fields): body.customer.id, response.items[].sku, query.page. eq and neq
// read the indexed field_pairs; gt, lt and between the numeric ones.
//
// Conditions of one field and operator combine the way a facet reads: the
// values of eq (and contains) are alternatives, any one matches; the values
// of neq (and ncontains) are all excluded. Everything else is ANDed, with
// each other and with the older one-value parameters.
//
// The fields, their operators and the SQL each renders live in the query
// engine (ADR 0027): the requests dataset declares them, package filter
// parses and groups the conditions, package chsql prints them. This file
// only adapts the request log's signatures to it.

// maxConditions bounds the conditions of one read.
const maxConditions = filter.MaxConditions

// maxConditionValue bounds the value of one condition.
const maxConditionValue = filter.MaxValue

// condition is one parsed `field:op:value`, op in its legacy spelling.
type condition struct {
	field, op, value string
}

// requestsDataset is the requests dataset as the request log filters it;
// filtering never lists dynamic fields, so it needs no catalog.
var requestsDataset = requests.Dataset(nil, nil)

// extractedField reports whether field names an extracted field (body.,
// response., query.).
func extractedField(field string) bool { return requests.Extracted(field) }

// filterDoc documents the filter parameter on every operation that takes it.
const filterDoc = "Repeatable field:op:value conditions, the Explore URL scheme. Fields and operators: path, url, consumer, " +
	"consumer_group, ip, user_agent, trace_id, release and commit take eq, neq, contains and ncontains; method, app, env, status and level take eq and " +
	"neq (status values are codes 404, classes 4xx or ranges 500-503; level values are success, warning and error); latency (ms), request_size and response_size (bytes) take " +
	"gt (at least), lt (at most) and between (a-b), as do db_ms and http_ms (the request's database and outbound HTTP time in ms, " +
	"from its dependency summary; a request without a summary matches none of them); payload takes contains; sampled takes eq true or false. Extracted fields " +
	"body.<path> (request body), response.<path> (response body) and query.<name> (URL query) take eq, neq, contains, ncontains, " +
	"gt, lt and between (a-b, or a..b with negatives); paths are as GET /requests/fields lists them (items[].sku, users.{id}). The values of one " +
	"field's eq or contains are alternatives; its neq and ncontains values are all excluded; everything else is ANDed. " +
	"release and commit also take eq and neq with an empty value (release:eq:): the requests without one, or with one. " +
	"GET /api/v1/datasets/requests/fields lists the same fields with types and descriptions."

// legacyOp is the legacy spelling of an engine operator.
func legacyOp(op schema.Op) string {
	switch op {
	case schema.OpGte:
		return "gt"
	case schema.OpLte:
		return "lt"
	}
	return string(op)
}

// engineOp is the engine operator of a legacy spelling.
func engineOp(op string) schema.Op {
	switch op {
	case "gt":
		return schema.OpGte
	case "lt":
		return schema.OpLte
	}
	return schema.Op(op)
}

// parseCondition reads one `field:op:value`; the value may itself hold colons.
func parseCondition(s string) (condition, error) {
	c, err := filter.ParseCondition(s, &requestsDataset)
	if err != nil {
		return condition{}, err
	}
	return condition{field: c.Field, op: legacyOp(c.Op), value: c.Value()}, nil
}

// conditionClause is the SQL of one condition, positive: eq, contains, gt,
// lt and between as they read; neq and ncontains as their eq and contains,
// which the caller negates.
func conditionClause(c condition) (string, []any, error) {
	f, ok := requestsDataset.Field(c.field)
	if !ok {
		return "", nil, fmt.Errorf("unknown filter field %q", c.field)
	}
	return chsql.Cond(filter.Cond{Field: f.Key, Op: engineOp(c.op), Values: []string{c.value}}, f)
}

// withoutField drops the conditions on field: a facet counts its own values
// under every other filter, so ticking one value never hides the others.
func withoutField(raw []string, field string) []string {
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		f, _, _ := strings.Cut(s, ":")
		if strings.EqualFold(strings.TrimSpace(f), field) {
			continue
		}
		out = append(out, s)
	}
	return out
}

// conditionFilter appends the WHERE clauses of raw conditions to clauses.
// One field's eq values form one OR group, as do its contains values; each
// neq and ncontains value is a NOT clause of its own.
func conditionFilter(raw []string, clauses []string, args []any) ([]string, []any, error) {
	if len(raw) > maxConditions {
		return nil, nil, huma.Error422UnprocessableEntity(fmt.Sprintf("at most %d filter conditions", maxConditions))
	}
	expr, err := filter.ParseConditions(raw, &requestsDataset)
	if err != nil {
		return nil, nil, huma.Error422UnprocessableEntity("invalid filter: " + err.Error())
	}
	fields := map[string]*schema.Field{}
	for _, k := range filter.Fields(expr) {
		fields[k], _ = requestsDataset.Field(k)
	}
	more, margs, err := chsql.Where(expr, fields)
	if err != nil {
		return nil, nil, huma.Error422UnprocessableEntity("invalid filter: " + err.Error())
	}
	return append(clauses, more...), append(args, margs...), nil
}

// applyConditions appends the WHERE clauses of parsed conditions, built by
// clause, to clauses, grouped as conditionFilter describes. The logs module
// still builds its filter with it.
func applyConditions(conds []condition, clauses []string, args []any, clause func(condition) (string, []any, error)) ([]string, []any, error) {
	type group struct {
		sql  []string
		args []any
	}
	groups := map[string]*group{}
	var order []string
	for _, c := range conds {
		sql, a, err := clause(c)
		if err != nil {
			return nil, nil, huma.Error422UnprocessableEntity("invalid filter: " + err.Error())
		}
		switch c.op {
		case "eq", "contains":
			key := c.field + ":" + c.op
			g, ok := groups[key]
			if !ok {
				g = &group{}
				groups[key] = g
				order = append(order, key)
			}
			g.sql = append(g.sql, sql)
			g.args = append(g.args, a...)
		case "neq", "ncontains":
			clauses = append(clauses, "NOT ("+sql+")")
			args = append(args, a...)
		default:
			clauses = append(clauses, sql)
			args = append(args, a...)
		}
	}
	for _, key := range order {
		g := groups[key]
		if len(g.sql) == 1 {
			clauses = append(clauses, g.sql[0])
		} else {
			clauses = append(clauses, "("+strings.Join(g.sql, " OR ")+")")
		}
		args = append(args, g.args...)
	}
	return clauses, args, nil
}
