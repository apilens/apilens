//go:build integration

package query_test

import (
	"fmt"
	"math"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/datasets/spans"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// run posts a query with key and fails the test unless it answers 200.
func (e engineEnv) run(t *testing.T, key string, body map[string]any) frameOut {
	t.Helper()
	var f frameOut
	if code := e.do(t, http.MethodPost, key, "/api/v1/query", body, &f); code != http.StatusOK {
		var raw map[string]any
		e.do(t, http.MethodPost, key, "/api/v1/query", body, &raw)
		t.Fatalf("POST /query %v = %d: %v", body, code, raw)
	}
	return f
}

// page reads every raw row of body through its cursor, by the string column
// col, failing on a row read twice.
func (e engineEnv) page(t *testing.T, key string, body map[string]any, col string) []string {
	t.Helper()
	var out []string
	seen := map[string]bool{}
	for range 50 {
		f := e.run(t, key, body)
		for _, v := range f.col(col) {
			s := fmt.Sprint(v)
			if seen[s] {
				t.Fatalf("%s %s read twice", col, s)
			}
			seen[s] = true
			out = append(out, s)
		}
		if f.Meta.NextCursor == "" {
			return out
		}
		body["cursor"] = f.Meta.NextCursor
	}
	t.Fatal("too many pages")
	return nil
}

func agg(measures ...string) []any {
	out := make([]any, len(measures))
	for i, m := range measures {
		out[i] = map[string]any{"measure": m}
	}
	return out
}

// The logs dataset reads api_logs with the Logs page's fields and the
// attribute convention: text and numeric attributes, facets and groups by
// attribute, keyset paging through logs that share a millisecond, and only
// the caller's project.
func TestLogsDataset(t *testing.T) {
	e := newEngineEnv(t)
	key := e.mine.ReadKey
	at := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Millisecond)
	var rows []pipeline.LogRow
	levels := []string{"INFO", "INFO", "WARNING", "ERROR", "CRITICAL", "DEBUG"}
	for i := range 12 {
		tenant := "acme"
		if i%3 == 0 {
			tenant = "globex"
		}
		rows = append(rows, pipeline.LogRow{
			ProjectID: e.mine.ProjectID, AppID: e.mine.AppID, Environment: "production",
			// Pairs of logs share a millisecond: the cursor's second key orders them.
			Timestamp: at.Add(time.Duration(i/2) * time.Second), Level: levels[i%len(levels)], Message: fmt.Sprintf("charge %d done", i),
			LoggerName: "app.payments", LogID: uuid.Must(uuid.NewV7()), TraceID: fmt.Sprintf("t%02d", i),
			Attributes: map[string]string{"tenant": tenant, "amount": fmt.Sprint(i * 10)}, AttrNumber: map[string]float64{"amount": float64(i * 10)},
		})
	}
	rows = append(rows, pipeline.LogRow{ProjectID: e.theirs.ProjectID, AppID: e.theirs.AppID, Environment: "production", Timestamp: at,
		Level: "ERROR", Message: "theirs", LogID: uuid.Must(uuid.NewV7()), Attributes: map[string]string{"tenant": "acme"}})
	if err := pipeline.ClickHouseInserters(e.conn).Logs(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	q := func(extra map[string]any) map[string]any {
		body := map[string]any{"dataset": "logs", "time": map[string]any{"range": "1h"}}
		for k, v := range extra {
			body[k] = v
		}
		return body
	}

	total := e.run(t, key, q(map[string]any{"request_type": "scalar", "aggregations": agg("logs", "errors", "warnings", "error_rate")}))
	if total.Meta.Source != "api_logs" || total.sum("logs") != 12 || total.sum("errors") != 4 || total.sum("warnings") != 2 {
		t.Fatalf("totals = %+v %v", total.Meta, total.Values)
	}
	// The default measure is the dataset's count.
	if def := e.run(t, key, q(map[string]any{"request_type": "scalar"})); def.sum("logs") != 12 {
		t.Fatalf("default measure = %+v", def.Fields)
	}
	for name, c := range map[string]struct {
		body map[string]any
		want float64
	}{
		"level":            {map[string]any{"filters": []any{"level:eq:error", "level:eq:critical"}}, 4},
		"severity":         {map[string]any{"where": "severity >= 13"}, 6},
		"text attribute":   {map[string]any{"filters": []any{"attr.tenant:eq:globex"}}, 4},
		"numeric":          {map[string]any{"where": "attr.amount > 50 AND attr.tenant = acme"}, 4},
		"between":          {map[string]any{"filters": []any{"attr.amount:between:20..40"}}, 3},
		"exists":           {map[string]any{"where": "NOT attr.missing EXISTS"}, 12},
		"bare search term": {map[string]any{"where": `"charge 1"`}, 3},
	} {
		body := q(map[string]any{"request_type": "scalar"})
		for k, v := range c.body {
			body[k] = v
		}
		if got := e.run(t, key, body).sum("logs"); got != c.want {
			t.Errorf("%s: %v logs, want %v", name, got, c.want)
		}
	}

	// Attributes group and facet like declared fields.
	byTenant := e.run(t, key, q(map[string]any{"request_type": "scalar", "group_by": []any{"attr.tenant"}, "order": []any{map[string]any{"by": "attr.tenant"}}}))
	if got := byTenant.col("attr.tenant"); !slices.Equal(got, []any{"acme", "globex"}) || byTenant.col("logs")[0] != float64(8) {
		t.Fatalf("by tenant = %v %v", got, byTenant.col("logs"))
	}
	facet := e.run(t, key, q(map[string]any{"request_type": "facet", "group_by": []any{"attr.tenant"}}))
	if got := facet.col("value"); !slices.Equal(got, []any{"acme", "globex"}) || facet.col("count")[0] != float64(8) {
		t.Fatalf("facet = %v %v", got, facet.col("count"))
	}

	// Raw rows, newest first, each read once across pages.
	traces := e.page(t, key, q(map[string]any{"request_type": "raw", "select": []any{"trace_id", "level", "attr.tenant"}, "limit": 5}), "trace_id")
	if len(traces) != 12 || traces[0] < traces[len(traces)-1] {
		t.Fatalf("paged %v", traces)
	}

	// The other project's key sees its one log.
	if their := e.run(t, e.theirs.ReadKey, q(map[string]any{"request_type": "scalar"})); their.sum("logs") != 1 {
		t.Fatalf("their logs = %v", their.sum("logs"))
	}

	// describe: the attribute keys come from api_log_fields.
	var fields struct {
		Fields []struct {
			Key, Type string
			Dynamic   bool
		} `json:"fields"`
	}
	if code := e.do(t, http.MethodGet, key, "/api/v1/datasets/logs/fields?search=attr.", nil, &fields); code != http.StatusOK {
		t.Fatalf("fields = %d", code)
	}
	var dyn []string
	for _, f := range fields.Fields {
		if f.Dynamic {
			dyn = append(dyn, f.Key+":"+f.Type)
		}
	}
	slices.Sort(dyn)
	if !slices.Equal(dyn, []string{"attr.amount:number", "attr.tenant:string"}) {
		t.Fatalf("dynamic log fields = %v", dyn)
	}
}

// The spans dataset weighs by sampling_weight with the trace pages'
// estimators, filters numeric attributes, and pages through spans that share
// a millisecond.
func TestSpansDataset(t *testing.T) {
	e := newEngineEnv(t)
	key := e.mine.ReadKey
	at := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Millisecond)
	var rows []pipeline.SpanRow
	for i := range 10 {
		status, weight := "ok", 1.0
		if i < 4 {
			weight = 5 // four sampled spans standing for 20 calls
		}
		if i%5 == 0 {
			status = "error"
		}
		rows = append(rows, pipeline.SpanRow{
			ProjectID: e.mine.ProjectID, AppID: e.mine.AppID, Environment: "production",
			// Spans share a millisecond and differ in microseconds.
			Timestamp: at.Add(time.Duration(i/3)*time.Millisecond + time.Duration(i)*time.Microsecond),
			TraceID:   fmt.Sprintf("%032x", i/2), SpanID: fmt.Sprintf("%016x", i+1), Name: "SELECT orders", Kind: "client",
			ServiceName: "storefront", DurationMs: float64(10 * (i + 1)), Status: status, DepKind: "db", DepSystem: "postgresql",
			Attributes: map[string]string{"db.rows": fmt.Sprint(i)}, AttrNumber: map[string]float64{"db.rows": float64(i)},
			SamplingWeight: weight,
		})
	}
	rows = append(rows, pipeline.SpanRow{ProjectID: e.theirs.ProjectID, AppID: e.theirs.AppID, Timestamp: at, TraceID: fmt.Sprintf("%032x", 99),
		SpanID: fmt.Sprintf("%016x", 99), Name: "theirs", Kind: "server", Status: "ok", SamplingWeight: 1})
	if err := pipeline.ClickHouseInserters(e.conn).Spans(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	q := func(extra map[string]any) map[string]any {
		body := map[string]any{"dataset": "spans", "time": map[string]any{"range": "1h"}}
		for k, v := range extra {
			body[k] = v
		}
		return body
	}

	f := e.run(t, key, q(map[string]any{"request_type": "scalar", "aggregations": agg("spans", "stored_spans", "errors", "error_rate", "p95_duration_ms", "avg_duration_ms", "traces", "spans_margin")}))
	// Weighted: 4 spans of weight 5 and 6 of weight 1. Errors: i = 0 (weight 5) and 5 (weight 1).
	if f.Meta.Source != "api_spans" || f.sum("spans") != 26 || f.sum("stored_spans") != 10 || f.sum("errors") != 6 || f.sum("traces") != 5 {
		t.Fatalf("span totals = %v %v", f.Fields, f.Values)
	}
	if got := f.sum("error_rate"); math.Abs(got-6.0/26) > 1e-6 {
		t.Errorf("error_rate = %v", got)
	}
	// The same estimators as the trace pages, computed directly.
	var p95, avg float64
	if err := e.conn.QueryRow(e.ctx, `SELECT toFloat64(`+spans.Quantiles+`[2]), sum(sampling_weight * duration_ms) / `+spans.Count+
		` FROM api_spans WHERE project_id = ?`, e.mine.ProjectID).Scan(&p95, &avg); err != nil {
		t.Fatal(err)
	}
	if math.Abs(f.sum("p95_duration_ms")-p95) > 1e-3 || math.Abs(f.sum("avg_duration_ms")-avg) > 1e-3 {
		t.Errorf("p95 %v avg %v, want %v and %v", f.sum("p95_duration_ms"), f.sum("avg_duration_ms"), p95, avg)
	}
	if f.sum("spans_margin") <= 0 {
		t.Errorf("a weighted estimate has a margin, got %v", f.sum("spans_margin"))
	}

	// A numeric attribute, a dependency field, and the weighted facet count.
	if got := e.run(t, key, q(map[string]any{"request_type": "scalar", "where": "attr.db.rows >= 6 AND dep_system = postgresql", "aggregations": agg("stored_spans")})).sum("stored_spans"); got != 4 {
		t.Errorf("db.rows >= 6: %v spans, want 4", got)
	}
	facet := e.run(t, key, q(map[string]any{"request_type": "facet", "group_by": []any{"status"}}))
	if !slices.Equal(facet.col("value"), []any{"ok", "error"}) || facet.col("count")[0] != float64(20) {
		t.Errorf("status facet = %v %v", facet.col("value"), facet.col("count"))
	}

	// Each span read once although three share each millisecond.
	ids := e.page(t, key, q(map[string]any{"request_type": "raw", "select": []any{"span_id", "duration", "attr.db.rows"}, "limit": 3}), "span_id")
	if len(ids) != 10 {
		t.Fatalf("paged %d spans: %v", len(ids), ids)
	}

	if their := e.run(t, e.theirs.ReadKey, q(map[string]any{"request_type": "scalar"})); their.sum("spans") != 1 {
		t.Fatalf("their spans = %v", their.sum("spans"))
	}
}

// The rum dataset estimates events and sessions from each session's weight,
// and reads browser error attributes.
func TestRumDataset(t *testing.T) {
	e := newEngineEnv(t)
	key := e.mine.ReadKey
	at := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Millisecond)
	sampled, full := uuid.New(), uuid.New()
	var rows []pipeline.RumEventRow
	for i, ev := range []struct {
		session uuid.UUID
		typ     string
		weight  float64
	}{
		{sampled, "view", 4}, {sampled, "resource", 4}, {sampled, "error", 4},
		{full, "view", 1}, {full, "view", 1}, {full, "resource", 1}, {full, "error", 1},
	} {
		r := pipeline.RumEventRow{
			ProjectID: e.mine.ProjectID, AppID: e.mine.AppID, Environment: "production", Timestamp: at.Add(time.Duration(i) * time.Second),
			Type: ev.typ, EventID: fmt.Sprintf("e%d", i), SessionID: ev.session, ViewID: uuid.New(), ViewName: "/orders/{id}", ViewPath: "/orders/42",
			SamplingWeight: ev.weight, BrowserName: "Chrome",
		}
		switch ev.typ {
		case "resource":
			r.Method, r.URLPath, r.StatusCode, r.DurationMs = "GET", "/v1/orders", 503, 120
		case "error":
			r.ErrorType, r.Message = "TypeError", "x is undefined"
			r.Attributes, r.AttrNumber = map[string]string{"cart.items": "3"}, map[string]float64{"cart.items": 3}
		}
		rows = append(rows, r)
	}
	if err := pipeline.ClickHouseInserters(e.conn).RumEvents(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	q := func(extra map[string]any) map[string]any {
		body := map[string]any{"dataset": "rum", "time": map[string]any{"range": "1h"}}
		for k, v := range extra {
			body[k] = v
		}
		return body
	}
	f := e.run(t, key, q(map[string]any{"request_type": "scalar", "aggregations": agg("events", "stored_events", "views", "errors", "sessions", "stored_sessions", "failed_calls", "call_error_rate")}))
	if f.Meta.Source != "rum_events" || f.sum("events") != 16 || f.sum("stored_events") != 7 || f.sum("views") != 6 || f.sum("errors") != 5 ||
		f.sum("sessions") != 5 || f.sum("stored_sessions") != 2 || f.sum("failed_calls") != 5 || f.sum("call_error_rate") != 1 {
		t.Fatalf("rum totals = %v %v", f.Fields, f.Values)
	}
	if got := e.run(t, key, q(map[string]any{"request_type": "scalar", "where": "attr.cart.items > 2 AND browser = Chrome", "aggregations": agg("errors")})).sum("errors"); got != 5 {
		t.Errorf("errors with cart.items > 2 = %v, want 5", got)
	}
	byPage := e.run(t, key, q(map[string]any{"request_type": "scalar", "group_by": []any{"page", "type"}, "order": []any{map[string]any{"by": "type"}}}))
	if !slices.Equal(byPage.col("type"), []any{"error", "resource", "view"}) || byPage.col("page")[0] != "/orders/{id}" {
		t.Errorf("by page = %v %v", byPage.col("page"), byPage.col("type"))
	}
	events := e.page(t, key, q(map[string]any{"request_type": "raw", "select": []any{"event_id", "type", "session"}, "limit": 2}), "event_id")
	if len(events) != 7 || events[0] != "e6" {
		t.Fatalf("paged %v", events)
	}
	if their := e.run(t, e.theirs.ReadKey, q(map[string]any{"request_type": "scalar"})); their.sum("events") != 0 {
		t.Fatalf("their events = %v", their.sum("events"))
	}
}

// Request attributes follow the same convention: attr.<key> on the requests
// dataset reads attributes and attr_number of the raw rows, and the
// datasets endpoint and MCP list every dataset.
func TestRequestAttributesAndDatasetList(t *testing.T) {
	e := newEngineEnv(t)
	key := e.mine.ReadKey
	now := time.Now().UTC()
	var rows []pipeline.RequestRow
	for i := range 6 {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: e.mine.ProjectID, AppID: e.mine.AppID, Environment: "production", Timestamp: now.Add(-time.Duration(i+1) * time.Minute),
			Method: "GET", Path: "/orders/{id}", StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
			Attributes: map[string]string{"plan": fmt.Sprint(i)}, AttrNumber: map[string]float64{"plan": float64(i)},
		})
	}
	if err := pipeline.ClickHouseInserters(e.conn).Requests(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	f := e.run(t, key, map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "1h"}, "filters": []any{"attr.plan:gt:3"}})
	if f.sum("requests") != 3 || f.Meta.Source != "api_requests" {
		t.Fatalf("attr.plan >= 3: %v over %s", f.sum("requests"), f.Meta.Source)
	}

	var ds struct {
		Datasets []struct{ Name string } `json:"datasets"`
	}
	e.do(t, http.MethodGet, key, "/api/v1/datasets", nil, &ds)
	var names []string
	for _, d := range ds.Datasets {
		names = append(names, d.Name)
	}
	if !slices.Equal(names, []string{"logs", "requests", "rum", "spans"}) {
		t.Fatalf("datasets = %v", names)
	}
	var out map[string]any
	e.do(t, http.MethodPost, key, "/api/v1/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "describe_fields", "arguments": map[string]any{"dataset": "requests", "search": "attr.pl"}}}, &out)
	text := out["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(text, "attr.plan · number") {
		t.Fatalf("describe_fields = %s", text)
	}
}
