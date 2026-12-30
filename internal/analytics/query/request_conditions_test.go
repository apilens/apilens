package query

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestParseCondition(t *testing.T) {
	cases := map[string]condition{
		"status:eq:4xx":           {"status", "eq", "4xx"},
		"PATH:Contains:/a:b":      {"path", "contains", "/a:b"},
		"latency:between:10-200":  {"latency", "between", "10-200"},
		"consumer:ncontains: bot": {"consumer", "ncontains", "bot"},
		"trace_id:eq:abc":         {"trace_id", "eq", "abc"},
	}
	for in, want := range cases {
		got, err := parseCondition(in)
		if err != nil || got != want {
			t.Errorf("%q = %+v, %v; want %+v", in, got, err, want)
		}
	}
	for _, bad := range []string{"status", "status:eq", "status:eq:", "nope:eq:1", "method:contains:G", "payload:eq:x", "latency:eq:5", "path:eq:" + strings.Repeat("x", maxConditionValue+1)} {
		if _, err := parseCondition(bad); err == nil {
			t.Errorf("%q: expected an error", bad)
		}
	}
}

func TestConditionFilterGroups(t *testing.T) {
	clauses, args, err := conditionFilter([]string{
		"status:eq:4xx", "status:eq:500", "method:neq:get", "path:contains:pay", "path:contains:ord",
		"latency:between:10-20", "consumer:neq:bob", "sampled:eq:true", "app:eq:6f1c8a52-37e8-4a43-8a8e-0e8f5f6f5a10",
	}, []string{"project_id = ?"}, []any{"p"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"project_id = ?",
		"NOT (method = ?)",
		"response_time_ms BETWEEN ? AND ?",
		"NOT ((consumer_id = ? OR consumer_name = ?))",
		"((status_code BETWEEN ? AND ?) OR (status_code BETWEEN ? AND ?))",
		"((path ILIKE ? OR raw_path ILIKE ?) OR (path ILIKE ? OR raw_path ILIKE ?))",
		"sampled = 1",
		"app_id = ?",
	}
	if !slices.Equal(clauses, want) {
		t.Fatalf("clauses =\n%q\nwant\n%q", clauses, want)
	}
	if n := strings.Count(strings.Join(clauses, " "), "?"); n != len(args) {
		t.Fatalf("%d placeholders, %d args: %v", n, len(args), args)
	}
	if args[1] != "GET" || args[2] != 10.0 || args[3] != 20.0 {
		t.Fatalf("args = %v", args)
	}
	for _, bad := range []string{"app:eq:x", "status:neq:9xx", "latency:between:5", "latency:between:9-1", "request_size:gt:-1", "sampled:eq:maybe"} {
		if _, _, err := conditionFilter([]string{bad}, nil, nil); err == nil {
			t.Errorf("%q: expected an error", bad)
		}
	}
	if _, _, err := conditionFilter(make([]string, maxConditions+1), nil, nil); err == nil {
		t.Error("too many conditions accepted")
	}
}

func TestPathConditionMatchesRawURLs(t *testing.T) {
	// A route template matches exactly; other text also the raw URLs containing it, as the path parameter does.
	if sql, _, _ := conditionClause(condition{"path", "eq", "/orders/{id}"}); sql != "path = ?" {
		t.Fatalf("template: %s", sql)
	}
	if sql, args, _ := conditionClause(condition{"path", "neq", "/orders/42"}); sql != "(path = ? OR raw_path ILIKE ?)" || args[1] != "%/orders/42%" {
		t.Fatalf("raw: %s %v", sql, args)
	}
}

func TestWithoutField(t *testing.T) {
	got := withoutField([]string{"status:eq:4xx", "Status:neq:500", "method:eq:GET", "status"}, "status")
	if !slices.Equal(got, []string{"method:eq:GET"}) {
		t.Fatalf("got %q", got)
	}
}

func TestRequestFilterTakesConditions(t *testing.T) {
	in := &requestsInput{Method: "post", Filter: []string{"status:neq:5xx"}}
	clauses, _, err := requestFilter(in, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(clauses, []string{"method = ?", "NOT ((status_code BETWEEN ? AND ?))"}) {
		t.Fatalf("clauses = %q", clauses)
	}
	if _, _, err := requestFilter(&requestsInput{Filter: []string{"bogus"}}, nil, nil); err == nil {
		t.Fatal("bad condition accepted")
	}
}

func TestFacetQuery(t *testing.T) {
	q, args, err := facetQuery("consumer", "ali", 200, 0, []string{"project_id = ?"}, []any{"p"})
	if err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{"SELECT consumer_id AS v, argMaxIf(consumer_name, timestamp, consumer_name != '') AS l, count() AS n", "consumer_id != ''", "(consumer_id ILIKE ? OR consumer_name ILIKE ?)", "GROUP BY v ORDER BY n DESC, v LIMIT ?"} {
		if !strings.Contains(q, part) {
			t.Errorf("query lacks %q:\n%s", part, q)
		}
	}
	// The limit is capped at maxFacetValues (read one past it, for has_more).
	if len(args) != 5 || args[1] != "%ali%" || args[3] != maxFacetValues+1 || args[4] != 0 {
		t.Fatalf("args = %v", args)
	}
	// search only narrows the fields that take it.
	q, args, _ = facetQuery("status", "50", 20, 0, []string{"project_id = ?"}, []any{"p"})
	if strings.Contains(q, "ILIKE") || len(args) != 3 {
		t.Fatalf("status facet: %s %v", q, args)
	}
	if _, _, err := facetQuery("user_agent", "", 10, 0, nil, nil); err == nil {
		t.Fatal("unknown facet accepted")
	}
	// Client IPs are a facet, searched as typed and never listed without a limit.
	q, args, err = facetQuery("ip", "10.0", 20, 0, []string{"project_id = ?"}, []any{"p"})
	if err != nil || !strings.Contains(q, "SELECT ip_address AS v") || !strings.Contains(q, "ip_address != ''") || !strings.Contains(q, "ip_address ILIKE ?") || args[1] != "%10.0%" || args[2] != 21 {
		t.Fatalf("ip facet: %s %v %v", q, args, err)
	}
}

func TestTimelineBucketWidths(t *testing.T) {
	if timelineBucketWidths["minute"] != time.Minute || timelineBucketWidths["day"] != 24*time.Hour {
		t.Fatal("bucket widths")
	}
	// 7 days at one minute would be 10080 bars, past maxFixedBuckets: the auto width applies.
	if 7*24*time.Hour <= timelineBucketWidths["minute"]*maxFixedBuckets {
		t.Fatal("a week of minutes fits")
	}
}

func TestExtractedFieldConditions(t *testing.T) {
	cases := map[string]condition{
		"body.customer.id:eq:42":          {"body.customer.id", "eq", "42"},
		"body.Customer.ID:EQ:42":          {"body.Customer.ID", "eq", "42"}, // JSON keys keep their case
		"response.items[].sku:neq:A1":     {"response.items[].sku", "neq", "A1"},
		"response[].id:eq:7":              {"response[].id", "eq", "7"},
		"query.page:gt:2":                 {"query.page", "gt", "2"},
		"body.total:between:-5..10":       {"body.total", "between", "-5..10"},
		"release:eq:v2.3.1":               {"release", "eq", "v2.3.1"},
		"COMMIT:contains:abc":             {"commit", "contains", "abc"},
		"body.users.{id}.name:contains:a": {"body.users.{id}.name", "contains", "a"},
	}
	for in, want := range cases {
		got, err := parseCondition(in)
		if err != nil || got != want {
			t.Errorf("%q = %+v, %v; want %+v", in, got, err, want)
		}
	}
	for _, bad := range []string{"body:eq:1", "body.:eq:1", "headers.x:eq:1", "body.a b:eq:1", "release:gt:1"} {
		if _, err := parseCondition(bad); err == nil {
			t.Errorf("%q: expected an error", bad)
		}
	}

	for in, want := range map[string]string{
		"body.customer.id:eq:42":    "has(field_pairs, ?)",
		"body.note:contains:declin": "has(field_keys, ?) AND arrayExists",
		"body.total:gt:5":           "v >= ?, number_keys, number_values",
		"body.total:between:-5..10": "v BETWEEN ? AND ?",
		"body.customer.id:neq:42":   "NOT",
	} {
		clauses, _, err := conditionFilter([]string{in}, nil, nil)
		if err != nil || len(clauses) != 1 || !strings.Contains(clauses[0], want) {
			t.Errorf("%q: clauses %q, %v; want one containing %q", in, clauses, err, want)
		}
	}
	if _, _, err := conditionFilter([]string{"body.total:gt:lots"}, nil, nil); err == nil {
		t.Error("a non-numeric bound was taken")
	}
	_, args, _ := conditionFilter([]string{"body.customer.id:eq:42"}, nil, nil)
	if !slices.Contains(args, any("body.customer.id=42")) {
		t.Errorf("eq args %v: want the pair body.customer.id=42", args)
	}
}

// db_ms and http_ms read the request's dependency summary: the time of its
// groups of one kind, and only on a request that carries a summary.
func TestDependencyTimeConditions(t *testing.T) {
	const db = "arraySum(arrayFilter((v, k) -> k = 'db', dep_total_ms, dep_kinds))"
	const out = "arraySum(arrayFilter((v, k) -> k = 'http', dep_total_ms, dep_kinds))"
	for _, c := range []struct {
		in, sql string
		args    []any
	}{
		{"db_ms:gt:100", "(notEmpty(dep_kinds) AND " + db + " >= ?)", []any{100.0}},
		{"db_ms:lt:2.5", "(notEmpty(dep_kinds) AND " + db + " <= ?)", []any{2.5}},
		{"http_ms:gt:500", "(notEmpty(dep_kinds) AND " + out + " >= ?)", []any{500.0}},
		{"http_ms:between:10-200", "(notEmpty(dep_kinds) AND " + out + " BETWEEN ? AND ?)", []any{10.0, 200.0}},
	} {
		cond, err := parseCondition(c.in)
		if err != nil {
			t.Fatalf("%s: %v", c.in, err)
		}
		sql, args, err := conditionClause(cond)
		if err != nil || sql != c.sql || !slices.Equal(args, c.args) {
			t.Errorf("%s = %q %v, %v; want %q %v", c.in, sql, args, err, c.sql, c.args)
		}
	}
	// The plain numeric fields are untouched by the summary guard.
	if sql, _, _ := conditionClause(condition{"latency", "gt", "5"}); sql != "response_time_ms >= ?" {
		t.Fatalf("latency: %s", sql)
	}
	for _, bad := range []string{"db_ms:eq:5", "http_ms:contains:5", "db_ms:neq:5"} {
		if _, err := parseCondition(bad); err == nil {
			t.Errorf("%q: expected an error", bad)
		}
	}
	for _, bad := range []string{"db_ms:gt:fast", "db_ms:gt:-1", "http_ms:between:9-1", "http_ms:between:5"} {
		if _, _, err := conditionFilter([]string{bad}, nil, nil); err == nil {
			t.Errorf("%q: expected an error", bad)
		}
	}
}
