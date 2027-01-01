//go:build integration

package query_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

type frameOut struct {
	Fields []struct {
		Name, Type, Role string
	} `json:"fields"`
	Values [][]any `json:"values"`
	Meta   struct {
		Source     string `json:"source"`
		Rows       int    `json:"rows"`
		Truncated  bool   `json:"truncated"`
		NextCursor string `json:"next_cursor"`
		QueryID    string `json:"query_id"`
	} `json:"meta"`
}

// col is the values of the column named name.
func (f frameOut) col(name string) []any {
	for i, fl := range f.Fields {
		if fl.Name == name {
			return f.Values[i]
		}
	}
	return nil
}

func (f frameOut) sum(name string) float64 {
	var s float64
	for _, v := range f.col(name) {
		if n, ok := v.(float64); ok {
			s += n
		}
	}
	return s
}

type engineEnv struct {
	ctx          context.Context
	conn         driver.Conn
	mine, theirs bootstrap.Result
	url          string
}

func (e engineEnv) do(t *testing.T, method, key, path string, body any, out any) int {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, _ := http.NewRequestWithContext(e.ctx, method, e.url+path, r)
	req.Header.Set("Authorization", "Bearer "+key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	if out != nil && len(b) > 0 {
		if err := json.Unmarshal(b, out); err != nil {
			t.Fatalf("%s %s: %v: %s", method, path, err, b)
		}
	}
	return resp.StatusCode
}

func newEngineEnv(t *testing.T) engineEnv {
	t.Helper()
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	mine, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "other", ProjectSlug: "bank", AppSlug: "ledger", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q), nil)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return engineEnv{ctx: ctx, conn: conn, mine: mine, theirs: theirs, url: ts.URL}
}

// seedEngine writes 20 requests for mine and 7 for theirs over the last hour.
func seedEngine(t *testing.T, e engineEnv) {
	t.Helper()
	now := time.Now().UTC()
	type fx struct {
		method, path string
		code         uint16
		ms           float64
		consumer     string
	}
	fixture := []fx{
		{"GET", "/orders/{id}", 200, 20, "c1"}, {"GET", "/orders/{id}", 200, 30, "c1"}, {"GET", "/orders/{id}", 404, 5, "c2"},
		{"POST", "/orders", 201, 120, "c1"}, {"POST", "/orders", 500, 900, "c2"}, {"POST", "/orders", 503, 1500, "c3"},
		{"GET", "/health", 200, 1, ""}, {"GET", "/health", 200, 1, ""}, {"GET", "/health", 200, 2, ""}, {"GET", "/health", 200, 1, ""},
		{"PUT", "/checkout/{id}", 200, 300, "c3"}, {"PUT", "/checkout/{id}", 422, 40, "c3"}, {"PUT", "/checkout/{id}", 200, 280, "c1"},
		{"GET", "/orders/{id}", 200, 25, "c2"}, {"GET", "/orders/{id}", 200, 22, "c1"}, {"GET", "/orders/{id}", 500, 700, "c1"},
		{"DELETE", "/orders/{id}", 204, 15, "c1"}, {"DELETE", "/orders/{id}", 403, 3, "c2"}, {"GET", "/health", 200, 1, ""}, {"GET", "/health", 200, 2, ""},
	}
	var rows []pipeline.RequestRow
	for i, f := range fixture {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: e.mine.ProjectID, AppID: e.mine.AppID, Environment: "production", Timestamp: now.Add(-time.Duration(i+1) * time.Minute),
			Method: f.method, Path: f.path, RawPath: strings.ReplaceAll(f.path, "{id}", "42"), StatusCode: f.code, ResponseTimeMs: f.ms,
			ConsumerID: f.consumer, Sampled: true, TraceID: "trace" + string(rune('a'+i)),
		})
	}
	for i := range 7 {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: e.theirs.ProjectID, AppID: e.theirs.AppID, Environment: "production", Timestamp: now.Add(-time.Duration(i+1) * time.Minute),
			Method: "GET", Path: "/orders/{id}", RawPath: "/orders/1", StatusCode: 500, ResponseTimeMs: 50, ConsumerID: "c1", Sampled: true,
		})
	}
	if err := pipeline.ClickHouseInserters(e.conn).Requests(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
}

func TestQueryEngineEndToEnd(t *testing.T) {
	e := newEngineEnv(t)
	seedEngine(t, e)
	key := e.mine.ReadKey
	run := func(body map[string]any) frameOut {
		t.Helper()
		var f frameOut
		if code := e.do(t, http.MethodPost, key, "/api/v1/query", body, &f); code != http.StatusOK {
			var raw map[string]any
			e.do(t, http.MethodPost, key, "/api/v1/query", body, &raw)
			t.Fatalf("POST /query %v = %d: %v", body, code, raw)
		}
		return f
	}

	// Totals: the rollup and the raw rows agree, and the other project's rows never count.
	total := run(map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "6h"}, "aggregations": []any{map[string]any{"measure": "requests"}}})
	if total.Meta.Source != "api_requests_1m" || total.sum("requests") != 20 {
		t.Fatalf("rollup total = %v over %s, want 20 over api_requests_1m", total.sum("requests"), total.Meta.Source)
	}
	raw := run(map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "6h"}, "aggregations": []any{map[string]any{"measure": "requests"}, map[string]any{"measure": "consumers"}}})
	if raw.Meta.Source != "api_requests" || raw.sum("requests") != 20 || raw.sum("consumers") != 3 {
		t.Fatalf("raw total = %v requests, %v consumers over %s", raw.sum("requests"), raw.sum("consumers"), raw.Meta.Source)
	}

	// 5xx and error_rate, per endpoint, slowest first.
	ep := run(map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "6h"}, "group_by": []any{"method", "path"},
		"aggregations": []any{map[string]any{"measure": "requests"}, map[string]any{"measure": "server_errors"}, map[string]any{"measure": "error_rate"}, map[string]any{"measure": "p95_latency_ms", "as": "p95"}},
		"order":        []any{map[string]any{"by": "p95", "desc": true}}})
	if ep.sum("server_errors") != 3 || ep.col("path")[0] != "/orders" || len(ep.col("path")) != 5 {
		t.Fatalf("endpoints: paths %v, 5xx %v", ep.col("path"), ep.sum("server_errors"))
	}

	// The timeseries covers the whole window and sums to the total.
	ts := run(map[string]any{"dataset": "requests", "request_type": "timeseries", "time": map[string]any{"range": "1h"}, "aggregations": []any{map[string]any{"measure": "requests"}}})
	if ts.sum("requests") != 20 || ts.Meta.Rows < 59 {
		t.Fatalf("timeseries: %v requests in %d buckets", ts.sum("requests"), ts.Meta.Rows)
	}

	// filters and where agree with the request log, row for row.
	var log struct {
		Requests []struct{ Path string } `json:"requests"`
	}
	q := url.Values{"range": {"6h"}, "filter": {"status:eq:5xx", "latency:gt:800"}}
	if code := e.do(t, http.MethodGet, key, "/api/v1/requests?"+q.Encode(), nil, &log); code != http.StatusOK {
		t.Fatalf("GET /requests = %d", code)
	}
	rows := run(map[string]any{"dataset": "requests", "request_type": "raw", "time": map[string]any{"range": "6h"}, "filters": []any{"status:eq:5xx", "latency:gt:800"}, "select": []any{"path"}})
	if len(log.Requests) != 2 || rows.Meta.Rows != len(log.Requests) {
		t.Fatalf("engine %d rows, request log %d", rows.Meta.Rows, len(log.Requests))
	}
	or := run(map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "6h"}, "where": `status = 5xx OR (path = "/checkout/{id}" AND latency >= 250)`})
	if or.sum("requests") != 5 {
		t.Fatalf("where with OR counted %v, want 5", or.sum("requests"))
	}

	// Facets match GET /requests/facets.
	facet := run(map[string]any{"dataset": "requests", "request_type": "facet", "time": map[string]any{"range": "6h"}, "group_by": []any{"status"}})
	var old requestFacets
	e.do(t, http.MethodGet, key, "/api/v1/requests/facets?range=6h&field=status", nil, &old)
	if facet.Meta.Rows != len(old.Values) || facet.col("value")[0] != old.Values[0].Value {
		t.Fatalf("facet %v vs %v", facet.col("value"), old.pairs())
	}

	// Raw rows page with the cursor until every row was read once.
	seen := map[string]bool{}
	cursor := ""
	for page := 0; page < 10; page++ {
		body := map[string]any{"dataset": "requests", "request_type": "raw", "time": map[string]any{"range": "6h"}, "select": []any{"trace_id"}, "limit": 6}
		if cursor != "" {
			body["cursor"] = cursor
		}
		f := run(body)
		for _, v := range f.col("trace_id") {
			if seen[v.(string)] {
				t.Fatalf("row %v read twice", v)
			}
			seen[v.(string)] = true
		}
		if cursor = f.Meta.NextCursor; cursor == "" {
			break
		}
	}
	if len(seen) != 20 {
		t.Fatalf("paged %d rows, want 20", len(seen))
	}

	// Mistakes answer 422 naming the key and a fix.
	var bad map[string]any
	if code := e.do(t, http.MethodPost, key, "/api/v1/query", map[string]any{"dataset": "requests", "request_type": "raw", "filters": []any{"endpont:eq:/a"}}, &bad); code != http.StatusUnprocessableEntity || !strings.Contains(bad["detail"].(string), `did you mean "path"`) {
		t.Fatalf("bad field = %d %v", code, bad)
	}

	// Validate says what it would read, with ClickHouse's estimate.
	var v map[string]any
	if code := e.do(t, http.MethodPost, key, "/api/v1/query/validate?estimate=true", map[string]any{"dataset": "requests", "request_type": "timeseries", "time": map[string]any{"range": "7d"}}, &v); code != http.StatusOK || v["source"] != "api_requests_1h" {
		t.Fatalf("validate = %d %v", code, v)
	}

	// Every read is tagged in system.query_log with its project.
	if err := e.conn.Exec(e.ctx, "SYSTEM FLUSH LOGS"); err != nil {
		t.Fatal(err)
	}
	var tagged uint64
	if err := e.conn.QueryRow(e.ctx, "SELECT count() FROM system.query_log WHERE query_id = ? AND JSONExtractString(log_comment, 'project_id') = ?",
		total.Meta.QueryID, e.mine.ProjectID.String()).Scan(&tagged); err != nil || tagged == 0 {
		t.Fatalf("query %s not tagged in system.query_log (%d, %v)", total.Meta.QueryID, tagged, err)
	}

	// The other project's key reads only its own rows.
	var their frameOut
	e.do(t, http.MethodPost, e.theirs.ReadKey, "/api/v1/query", map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "6h"}}, &their)
	if their.sum("requests") != 7 {
		t.Fatalf("their total = %v, want 7", their.sum("requests"))
	}
}

func TestDatasetsAndMCP(t *testing.T) {
	e := newEngineEnv(t)
	seedEngine(t, e)
	key := e.mine.ReadKey

	var ds struct {
		Datasets []struct{ Name string } `json:"datasets"`
	}
	if code := e.do(t, http.MethodGet, key, "/api/v1/datasets", nil, &ds); code != http.StatusOK || !slices.ContainsFunc(ds.Datasets, func(d struct{ Name string }) bool { return d.Name == "requests" }) {
		t.Fatalf("datasets = %d %+v", code, ds)
	}
	var fields struct {
		Fields   []struct{ Key string } `json:"fields"`
		Measures []struct{ Key string } `json:"measures"`
	}
	e.do(t, http.MethodGet, key, "/api/v1/datasets/requests/fields", nil, &fields)
	if !slices.ContainsFunc(fields.Fields, func(f struct{ Key string }) bool { return f.Key == "level" }) || len(fields.Measures) < 10 {
		t.Fatalf("fields = %+v", fields)
	}

	rpc := func(k string, msg map[string]any) map[string]any {
		t.Helper()
		msg["jsonrpc"] = "2.0"
		var out map[string]any
		if code := e.do(t, http.MethodPost, k, query.MCPPath, msg, &out); code != http.StatusOK {
			t.Fatalf("mcp %v = %d %v", msg["method"], code, out)
		}
		return out
	}
	init := rpc(key, map[string]any{"id": 1, "method": "initialize", "params": map[string]any{"protocolVersion": "2025-11-25"}})
	if init["result"].(map[string]any)["serverInfo"].(map[string]any)["name"] != "apilens" {
		t.Fatalf("initialize = %v", init)
	}
	tools := rpc(key, map[string]any{"id": 2, "method": "tools/list"})["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 5 {
		t.Fatalf("%d tools", len(tools))
	}
	call := func(k, name string, args map[string]any) map[string]any {
		return rpc(k, map[string]any{"id": 3, "method": "tools/call", "params": map[string]any{"name": name, "arguments": args}})["result"].(map[string]any)
	}
	res := call(key, "run_query", map[string]any{"query": map[string]any{"dataset": "requests", "request_type": "raw", "filters": []any{"status:eq:5xx"}, "time": map[string]any{"range": "6h"}}})
	sc := res["structuredContent"].(map[string]any)
	frame := sc["frame"].(map[string]any)
	if res["isError"] != false || frame["meta"].(map[string]any)["rows"].(float64) != 3 || !strings.HasPrefix(sc["ui_url"].(string), "/project/shop/explore?") {
		t.Fatalf("run_query = %v", res)
	}
	// A model's mistake comes back as a tool error it can act on.
	res = call(key, "run_query", map[string]any{"query": map[string]any{"dataset": "requests", "groupBy": []any{"path"}}})
	text := res["content"].([]any)[0].(map[string]any)["text"].(string)
	if res["isError"] != true || !strings.Contains(text, "group_by") {
		t.Fatalf("bad key = %v", res)
	}
	// The project is the key's: the other key sees only its 7 rows.
	res = call(e.theirs.ReadKey, "run_query", map[string]any{"query": map[string]any{"dataset": "requests", "request_type": "scalar", "time": map[string]any{"range": "6h"}}})
	f := res["structuredContent"].(map[string]any)["frame"].(map[string]any)
	if f["values"].([]any)[0].([]any)[0].(float64) != 7 {
		t.Fatalf("their run_query = %v", f)
	}
	res = call(key, "get_field_values", map[string]any{"field": "path", "range": "6h"})
	if res["isError"] != false {
		t.Fatalf("get_field_values = %v", res)
	}
}
