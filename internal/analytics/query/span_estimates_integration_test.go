//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestSpanEstimates drives the two reads that estimate from stored spans
// (ADR 0018), GET /api/v1/dependencies/latency and GET
// /api/v1/traces/span-stats, over one hand-computable set of spans:
//
//	SELECT orders        10 at weight 10 (10 ms) + 5 failed at weight 1 (100 ms)
//	POST api.stripe.com  40 at weight 10 (10..49 ms) + 5 at weight 1 (1000..1004 ms)
//	GET sessions         100 at weight 2 (1 ms)
//	INSERT orders        5 at weight 1 (7 ms), under POST /checkout
func TestSpanEstimates(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)
	n := 0
	span := func(name, kind, system, target, op string, ms, weight float64) pipeline.SpanRow {
		n++
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", SpanID: fmt.Sprintf("%016x", n), ParentSpanID: "root", Name: name, Kind: kind,
			ServiceName: "storefront", DurationMs: ms, Status: "ok", RootMethod: "GET", RootPath: "/orders/{id}",
			Attribution: "request", DepKind: kind, DepSystem: system, DepTarget: target, DepOperation: op, SamplingWeight: weight}
	}
	var spans []pipeline.SpanRow
	for range 10 {
		spans = append(spans, span("SELECT orders", "db", "postgresql", "shop", "SELECT", 10, 10))
	}
	for range 5 { // failed requests are always kept: weight 1
		s := span("SELECT orders", "db", "postgresql", "shop", "SELECT", 100, 1)
		s.Status = "error"
		spans = append(spans, s)
	}
	for i := range 40 {
		spans = append(spans, span("POST api.stripe.com", "http", "http", "api.stripe.com", "POST", float64(10+i), 10))
	}
	for i := range 5 { // slow requests are always kept: weight 1
		spans = append(spans, span("POST api.stripe.com", "http", "http", "api.stripe.com", "POST", float64(1000+i), 1))
	}
	for range 100 {
		spans = append(spans, span("GET sessions", "cache", "redis", "", "GET", 1, 2))
	}
	for range 5 { // an older SDK sets no weight: the row's zero is stored as 1
		s := span("INSERT orders", "db", "postgresql", "shop", "INSERT", 7, 0)
		s.RootMethod, s.RootPath = "POST", "/checkout"
		spans = append(spans, s)
	}
	// Not a dependency call: in the span stats only.
	root := span("GET /orders/{id}", "server", "", "", "", 250, 10)
	root.DepKind, root.ParentSpanID = "", ""
	spans = append(spans, root)
	// Another project's spans, heavy enough to show in any number.
	for range 50 {
		s := span("SELECT orders", "db", "postgresql", "shop", "SELECT", 5000, 100)
		s.ProjectID, s.AppID = theirs.ProjectID, theirs.AppID
		spans = append(spans, s)
	}
	if err := pipeline.ClickHouseInserters(conn).Spans(ctx, spans); err != nil {
		t.Fatal(err)
	}

	type depRow struct {
		Kind           string  `json:"kind"`
		System         string  `json:"system"`
		Target         string  `json:"target"`
		Operation      string  `json:"operation"`
		Samples        uint64  `json:"samples"`
		EstimatedCalls float64 `json:"estimated_calls"`
		Margin         float64 `json:"margin"`
		Reliability    string  `json:"reliability"`
		P50Ms          float64 `json:"p50_ms"`
		P95Ms          float64 `json:"p95_ms"`
		P99Ms          float64 `json:"p99_ms"`
	}
	type depAnswer struct {
		Dependencies []depRow `json:"dependencies"`
		More         int      `json:"more"`
	}
	latency := func(key, query string) depAnswer {
		t.Helper()
		var out depAnswer
		if code := get(key, "/api/v1/dependencies/latency?range=1h"+query, &out); code != http.StatusOK {
			t.Fatalf("latency%s = %d", query, code)
		}
		if out.Dependencies == nil {
			t.Fatalf("latency%s: dependencies is null", query)
		}
		return out
	}
	ops := func(a depAnswer) string {
		s := ""
		for _, d := range a.Dependencies {
			s += d.Operation + " " + d.Target + ","
		}
		return s
	}

	t.Run("dependency latency", func(t *testing.T) {
		all := latency(mine.ReadKey, "")
		// By estimated total time: 16810, 1500, 200 and 35 ms.
		if got := ops(all); got != "POST api.stripe.com,SELECT shop,GET ,INSERT shop," || all.More != 0 {
			t.Fatalf("all = %s more %d", got, all.More)
		}
		stripe, sel, cache, ins := all.Dependencies[0], all.Dependencies[1], all.Dependencies[2], all.Dependencies[3]
		// 10 at weight 10 and 5 at weight 1: 105 calls, margin 1.96 * sqrt(10 * 90) = 58.8.
		if sel.Kind != "db" || sel.System != "postgresql" || sel.Samples != 15 || sel.EstimatedCalls != 105 || sel.Margin != 58.8 ||
			sel.Reliability != "low" || sel.P50Ms != 10 {
			t.Errorf("SELECT = %+v", sel)
		}
		// 405 calls, margin 1.96 * sqrt(40 * 90) = 117.6: enough samples, but
		// wider than a quarter of the estimate.
		if stripe.Samples != 45 || stripe.EstimatedCalls != 405 || stripe.Margin != 117.6 || stripe.Reliability != "low" {
			t.Errorf("stripe = %+v", stripe)
		}
		// The five slow calls are 11% of what is stored and 1.2% of the
		// calls: unweighted, the p95 would be one of them (1000 ms and more).
		if stripe.P50Ms < 25 || stripe.P50Ms > 35 || stripe.P95Ms < 40 || stripe.P95Ms > 60 || stripe.P99Ms < stripe.P95Ms {
			t.Errorf("stripe quantiles = %v %v %v, want about 30, 48 and above", stripe.P50Ms, stripe.P95Ms, stripe.P99Ms)
		}
		var unweighted float32
		if err := conn.QueryRow(ctx, `SELECT toFloat32(quantileBFloat16(0.95)(duration_ms)) FROM api_spans WHERE project_id = ? AND dep_target = 'api.stripe.com'`,
			mine.ProjectID).Scan(&unweighted); err != nil {
			t.Fatal(err)
		}
		if unweighted < 1000 {
			t.Errorf("unweighted p95 = %v, want one of the slow calls", unweighted)
		}
		// 100 at weight 2: 200 calls, margin 1.96 * sqrt(100 * 2) = 27.72.
		if cache.Kind != "cache" || cache.Samples != 100 || cache.EstimatedCalls != 200 || cache.Margin != 27.72 || cache.Reliability != "high" ||
			cache.P50Ms != 1 || cache.P99Ms != 1 {
			t.Errorf("cache = %+v", cache)
		}
		// Every weight is 1: nothing is extrapolated, however few the samples.
		if ins.Samples != 5 || ins.EstimatedCalls != 5 || ins.Margin != 0 || ins.Reliability != "exact" || ins.P50Ms != 7 || ins.P95Ms != 7 {
			t.Errorf("INSERT = %+v", ins)
		}

		if got := ops(latency(mine.ReadKey, "&kind=db")); got != "SELECT shop,INSERT shop," {
			t.Errorf("kind=db = %s", got)
		}
		// The endpoint scope is that of the request that made the call.
		if got := ops(latency(mine.ReadKey, "&method=post&path="+url.QueryEscape("/checkout"))); got != "INSERT shop," {
			t.Errorf("checkout = %s", got)
		}
		if got := ops(latency(mine.ReadKey, "&app="+mine.AppID.String())); got != "POST api.stripe.com,SELECT shop,GET ,INSERT shop," {
			t.Errorf("my app = %s", got)
		}
		for _, q := range []string{"&env=staging", "&app=" + theirs.AppID.String(), "&path=" + url.QueryEscape("/nowhere")} {
			if got := latency(mine.ReadKey, q); len(got.Dependencies) != 0 || got.More != 0 {
				t.Errorf("%s = %+v", q, got)
			}
		}
		// The other project reads only its own 50 spans at weight 100.
		their := latency(theirs.ReadKey, "")
		if len(their.Dependencies) != 1 || their.Dependencies[0].Samples != 50 || their.Dependencies[0].EstimatedCalls != 5000 ||
			their.Dependencies[0].P50Ms < 4980 || their.Dependencies[0].P50Ms > 5000 { // within 0.4% of 5000 ms
			t.Errorf("theirs = %+v", their.Dependencies)
		}
		if code := get(mine.ReadKey, "/api/v1/dependencies/latency?range=nope", nil); code != http.StatusUnprocessableEntity {
			t.Errorf("bad range = %d", code)
		}
		if code := get(mine.ReadKey, "/api/v1/dependencies/latency?range=1h&kind=nope", nil); code != http.StatusUnprocessableEntity {
			t.Errorf("bad kind = %d", code)
		}
		if code := get("", "/api/v1/dependencies/latency?range=1h", nil); code != http.StatusUnauthorized {
			t.Errorf("no key = %d", code)
		}
	})

	type statRow struct {
		ServiceName      string  `json:"service_name"`
		Kind             string  `json:"kind"`
		Name             string  `json:"name"`
		Samples          uint64  `json:"samples"`
		EstimatedCount   float64 `json:"estimated_count"`
		Margin           float64 `json:"margin"`
		Reliability      string  `json:"reliability"`
		EstimatedTotalMs float64 `json:"estimated_total_ms"`
		AvgMs            float64 `json:"avg_ms"`
		P50Ms            float64 `json:"p50_ms"`
		P95Ms            float64 `json:"p95_ms"`
		ErrorRate        float64 `json:"error_rate"`
	}
	type statAnswer struct {
		Spans []statRow `json:"spans"`
		More  bool      `json:"more"`
	}
	stats := func(key, query string) statAnswer {
		t.Helper()
		var out statAnswer
		if code := get(key, "/api/v1/traces/span-stats?range=1h"+query, &out); code != http.StatusOK {
			t.Fatalf("span-stats%s = %d", query, code)
		}
		if out.Spans == nil {
			t.Fatalf("span-stats%s: spans is null", query)
		}
		return out
	}
	names := func(a statAnswer) string {
		s := ""
		for _, r := range a.Spans {
			s += r.Name + ","
		}
		return s
	}

	t.Run("span stats", func(t *testing.T) {
		all := stats(mine.ReadKey, "")
		// By estimated total time: 16810, 2500 (one root span at weight 10), 1500, 200, 35.
		if got := names(all); got != "POST api.stripe.com,GET /orders/{id},SELECT orders,GET sessions,INSERT orders," || all.More {
			t.Fatalf("all = %s more %v", got, all.More)
		}
		stripe, root, sel, cache, ins := all.Spans[0], all.Spans[1], all.Spans[2], all.Spans[3], all.Spans[4]
		// 10 * (10 + ... + 49) + (1000 + ... + 1004) = 11800 + 5010 ms over 405 runs.
		if stripe.ServiceName != "storefront" || stripe.Kind != "http" || stripe.Samples != 45 || stripe.EstimatedCount != 405 ||
			stripe.Margin != 117.6 || stripe.Reliability != "low" || stripe.EstimatedTotalMs != 16810 || stripe.AvgMs != 41.51 ||
			stripe.P95Ms < 40 || stripe.P95Ms > 60 || stripe.ErrorRate != 0 {
			t.Errorf("stripe = %+v", stripe)
		}
		// 10 * 10 * 10 + 5 * 100 = 1500 ms over 105 runs; the 5 failed ones weigh 5 of 105.
		if sel.Kind != "db" || sel.Samples != 15 || sel.EstimatedCount != 105 || sel.Margin != 58.8 || sel.Reliability != "low" ||
			sel.EstimatedTotalMs != 1500 || sel.AvgMs != 14.29 || sel.P50Ms != 10 || sel.ErrorRate != 0.0476 {
			t.Errorf("SELECT = %+v", sel)
		}
		// One span at weight 10: margin 1.96 * sqrt(90) = 18.59.
		if root.Kind != "server" || root.Samples != 1 || root.EstimatedCount != 10 || root.Margin != 18.59 || root.Reliability != "low" ||
			root.EstimatedTotalMs != 2500 || root.AvgMs != 250 || root.P50Ms != 250 {
			t.Errorf("root = %+v", root)
		}
		if cache.Samples != 100 || cache.EstimatedCount != 200 || cache.Margin != 27.72 || cache.Reliability != "high" ||
			cache.EstimatedTotalMs != 200 || cache.AvgMs != 1 {
			t.Errorf("cache = %+v", cache)
		}
		if ins.Samples != 5 || ins.EstimatedCount != 5 || ins.Margin != 0 || ins.Reliability != "exact" || ins.EstimatedTotalMs != 35 ||
			ins.AvgMs != 7 || ins.P50Ms != 7 || ins.P95Ms != 7 {
			t.Errorf("INSERT = %+v", ins)
		}

		if got := names(stats(mine.ReadKey, "&sort=estimated_count")); got != "POST api.stripe.com,GET sessions,SELECT orders,GET /orders/{id},INSERT orders," {
			t.Errorf("by count = %s", got)
		}
		byP95 := stats(mine.ReadKey, "&sort=p95_ms")
		if len(byP95.Spans) != 5 || byP95.Spans[0].Name != "GET /orders/{id}" || byP95.Spans[4].Name != "GET sessions" {
			t.Errorf("by p95 = %s", names(byP95))
		}
		for i := 1; i < len(byP95.Spans); i++ {
			if byP95.Spans[i].P95Ms > byP95.Spans[i-1].P95Ms {
				t.Errorf("by p95 is not descending: %s", names(byP95))
			}
		}
		if got := names(stats(mine.ReadKey, "&kind=db")); got != "SELECT orders,INSERT orders," {
			t.Errorf("kind=db = %s", got)
		}
		// q matches the name in any letter case; % is not a wildcard.
		if got := names(stats(mine.ReadKey, "&q=ORDERS")); got != "GET /orders/{id},SELECT orders,INSERT orders," {
			t.Errorf("q=ORDERS = %s", got)
		}
		if got := names(stats(mine.ReadKey, "&q="+url.QueryEscape("%"))); got != "" {
			t.Errorf("q=%% = %s", got)
		}
		if got := names(stats(mine.ReadKey, "&method=post&path="+url.QueryEscape("/checkout"))); got != "INSERT orders," {
			t.Errorf("checkout = %s", got)
		}
		if top := stats(mine.ReadKey, "&limit=2"); names(top) != "POST api.stripe.com,GET /orders/{id}," || !top.More {
			t.Errorf("limit 2 = %s more %v", names(top), top.More)
		}
		for _, q := range []string{"&env=staging", "&app=" + theirs.AppID.String()} {
			if got := stats(mine.ReadKey, q); len(got.Spans) != 0 || got.More {
				t.Errorf("%s = %+v", q, got)
			}
		}
		their := stats(theirs.ReadKey, "")
		if len(their.Spans) != 1 || their.Spans[0].Samples != 50 || their.Spans[0].EstimatedCount != 5000 ||
			their.Spans[0].EstimatedTotalMs != 25000000 || their.Spans[0].Reliability != "low" {
			t.Errorf("theirs = %+v", their.Spans)
		}
		if code := get(mine.ReadKey, "/api/v1/traces/span-stats?range=1h&sort=nope", nil); code != http.StatusUnprocessableEntity {
			t.Errorf("bad sort = %d", code)
		}
		if code := get(mine.ReadKey, "/api/v1/traces/span-stats?range=1h&limit=101", nil); code != http.StatusUnprocessableEntity {
			t.Errorf("limit 101 = %d", code)
		}
		if code := get("", "/api/v1/traces/span-stats?range=1h", nil); code != http.StatusUnauthorized {
			t.Errorf("no key = %d", code)
		}
	})
}
