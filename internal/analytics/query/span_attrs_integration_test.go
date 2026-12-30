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

// TestSpanAttrs checks span attribute conditions: on the span list they narrow
// the spans, on the trace reads they keep traces with a matching span, and the
// suggestions name the keys and values of the window, never another project's.
func TestSpanAttrs(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	span := func(trace, id, parent, name string, offsetMs int, attrs map[string]string) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(offsetMs) * time.Millisecond), TraceID: trace, SpanID: id, ParentSpanID: parent,
			Name: name, Kind: "client", ServiceName: "storefront", DurationMs: 5, Status: "ok", Attributes: attrs,
			RootMethod: "GET", RootPath: "/orders", Attribution: "request"}
	}
	t1, t2 := fmt.Sprintf("%032x", 0xb1), fmt.Sprintf("%032x", 0xb2)
	spans := []pipeline.SpanRow{
		span(t1, "00000000000000b1", "", "GET /orders", 0, map[string]string{"http.status_code": "200"}),
		span(t1, "00000000000000b2", "00000000000000b1", "SELECT orders", 1, map[string]string{"db.system": "postgresql", "db.statement": "SELECT * FROM orders"}),
		span(t2, "00000000000000c1", "", "GET /orders", 2, map[string]string{"http.status_code": "500"}),
		span(t2, "00000000000000c2", "00000000000000c1", "SELECT customers", 3, map[string]string{"db.system": "mysql", "db.statement": "SELECT * FROM customers"}),
	}
	spans[0].Kind, spans[2].Kind = "server", "server"
	foreign := span("ffffffffffffffffffffffffffffffff", "00000000000000f1", "", "GET /secret", 0, map[string]string{"secret.key": "x"})
	foreign.ProjectID, foreign.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, append(spans, foreign)); err != nil {
		t.Fatal(err)
	}
	attr := func(conds ...string) string {
		q := ""
		for _, c := range conds {
			q += "&attr=" + url.QueryEscape(c)
		}
		return q
	}

	t.Run("spans", func(t *testing.T) {
		for _, c := range []struct {
			query string
			want  uint64
		}{
			{attr("db.system:eq:postgresql"), 1},
			{attr("db.statement:contains:CUSTOMERS"), 1},
			{attr("db.system:exists"), 2},
			{attr("db.system:neq:mysql"), 3},
			{attr("db.system:exists", "db.statement:contains:orders"), 1},
			{attr("http.status_code:eq:500"), 1},
		} {
			var out struct {
				Total uint64 `json:"total"`
			}
			if code := get(mine.ReadKey, "/api/v1/spans?range=1h"+c.query, &out); code != http.StatusOK || out.Total != c.want {
				t.Fatalf("%s: status %d, %d spans, want %d", c.query, code, out.Total, c.want)
			}
		}
	})

	t.Run("traces with a matching span", func(t *testing.T) {
		for _, c := range []struct {
			query string
			want  []string
		}{
			{attr("db.system:eq:mysql"), []string{t2}},
			{attr("db.statement:contains:orders"), []string{t1}},
			{attr("db.system:exists"), []string{t1, t2}},
			// All conditions are of one span: none has both.
			{attr("db.system:eq:mysql", "http.status_code:eq:500"), nil},
			{"&span_name=" + url.QueryEscape("customers"), []string{t2}},
			{"&span_service=storefront" + attr("db.system:eq:postgresql"), []string{t1}},
		} {
			var out struct {
				Traces []struct {
					TraceID string `json:"trace_id"`
				} `json:"traces"`
			}
			if code := get(mine.ReadKey, "/api/v1/traces?range=1h"+c.query, &out); code != http.StatusOK {
				t.Fatalf("%s: status %d", c.query, code)
			}
			got := map[string]bool{}
			for _, r := range out.Traces {
				got[r.TraceID] = true
			}
			if len(got) != len(c.want) {
				t.Fatalf("%s: traces %v, want %v", c.query, got, c.want)
			}
			for _, w := range c.want {
				if !got[w] {
					t.Fatalf("%s: missing %s in %v", c.query, w, got)
				}
			}
		}
		var tl struct {
			Total uint64 `json:"total"`
		}
		if code := get(mine.ReadKey, "/api/v1/traces/timeline?range=1h"+attr("db.system:eq:mysql"), &tl); code != http.StatusOK || tl.Total != 1 {
			t.Fatalf("timeline: status %d, total %d, want 1", code, tl.Total)
		}
	})

	t.Run("suggestions", func(t *testing.T) {
		type sugg struct {
			Key    string `json:"key"`
			Values []struct {
				Value string `json:"value"`
				Spans uint64 `json:"spans"`
			} `json:"values"`
		}
		var keys sugg
		if code := get(mine.ReadKey, "/api/v1/spans/attributes?range=1h", &keys); code != http.StatusOK {
			t.Fatalf("keys: status %d", code)
		}
		names := map[string]uint64{}
		for _, v := range keys.Values {
			names[v.Value] = v.Spans
		}
		if names["db.system"] != 2 || names["http.status_code"] != 2 || names["secret.key"] != 0 {
			t.Fatalf("keys: %v", names)
		}
		var vals sugg
		if code := get(mine.ReadKey, "/api/v1/spans/attributes?range=1h&key=db.system"+attr("db.system:eq:mysql"), &vals); code != http.StatusOK {
			t.Fatalf("values: status %d", code)
		}
		// The key's own condition is left out: both values stay listed.
		if vals.Key != "db.system" || len(vals.Values) != 2 {
			t.Fatalf("values: %+v", vals)
		}
		var found sugg
		if code := get(mine.ReadKey, "/api/v1/spans/attributes?range=1h&q=STAT", &found); code != http.StatusOK || len(found.Values) != 2 {
			t.Fatalf("search: status %d, %+v", code, found)
		}
	})

	t.Run("bad conditions", func(t *testing.T) {
		for _, q := range []string{attr("db.system:like:x"), attr("bad key:eq:x"), attr("db.system:eq:")} {
			var out map[string]any
			if code := get(mine.ReadKey, "/api/v1/spans?range=1h"+q, &out); code != http.StatusUnprocessableEntity {
				t.Fatalf("%s: status %d, want 422", q, code)
			}
		}
	})
}
