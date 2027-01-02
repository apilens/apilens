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

// TestSpanList checks the Spans view's reads: stored spans one by one with
// their trace's endpoint, the filters, keyset paging, the chart's buckets and
// totals, and that another project's spans never show.
func TestSpanList(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	trace := fmt.Sprintf("%032x", 0xa1)
	span := func(id, parent, name, kind, dep, service string, offsetMs int, ms float64, status string) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(offsetMs) * time.Millisecond), TraceID: trace, SpanID: id, ParentSpanID: parent,
			Name: name, Kind: kind, DepKind: dep, ServiceName: service, DurationMs: ms, Status: status,
			RootMethod: "GET", RootPath: "/orders/{id}", Attribution: "request"}
	}
	spans := []pipeline.SpanRow{
		span("00000000000000a1", "", "GET /orders/{id}", "server", "", "storefront", 0, 120, "ok"),
		span("00000000000000a2", "00000000000000a1", "SELECT orders", "client", "db", "storefront", 5, 40, "ok"),
		span("00000000000000a3", "00000000000000a1", "SELECT order_items", "client", "db", "storefront", 50, 60, "error"),
		span("00000000000000a4", "00000000000000a1", "POST inventory", "client", "http", "inventory", 115, 2, "ok"),
	}
	foreign := span("00000000000000f1", "", "GET /secret", "server", "", "other", 0, 10, "ok")
	foreign.ProjectID, foreign.AppID, foreign.TraceID = theirs.ProjectID, theirs.AppID, "ffffffffffffffffffffffffffffffff"
	if err := ins.Spans(ctx, append(spans, foreign)); err != nil {
		t.Fatal(err)
	}

	type row struct {
		SpanID     string  `json:"span_id"`
		TraceID    string  `json:"trace_id"`
		Name       string  `json:"name"`
		Service    string  `json:"service"`
		DepKind    string  `json:"dep_kind"`
		Error      bool    `json:"error"`
		DurationMs float64 `json:"duration_ms"`
		RootPath   string  `json:"root_path"`
	}
	type list struct {
		Total      uint64 `json:"total"`
		Spans      []row  `json:"spans"`
		NextCursor string `json:"next_cursor"`
	}
	read := func(t *testing.T, key, query string) list {
		t.Helper()
		var out list
		if code := get(key, "/api/v1/spans?range=1h"+query, &out); code != http.StatusOK {
			t.Fatalf("spans%s: status %d", query, code)
		}
		return out
	}

	t.Run("rows", func(t *testing.T) {
		out := read(t, mine.ReadKey, "")
		if out.Total != 4 || len(out.Spans) != 4 {
			t.Fatalf("got %d of %d spans, want 4 of 4", len(out.Spans), out.Total)
		}
		if out.Spans[0].SpanID != "00000000000000a4" || out.Spans[0].RootPath != "/orders/{id}" || out.Spans[0].TraceID != trace {
			t.Fatalf("latest first with its trace's endpoint: %+v", out.Spans[0])
		}
		if slow := read(t, mine.ReadKey, "&sort=slowest"); slow.Spans[0].DurationMs != 120 {
			t.Fatalf("slowest first: %+v", slow.Spans[0])
		}
	})

	t.Run("filters", func(t *testing.T) {
		for _, c := range []struct {
			query string
			want  uint64
		}{
			{"&dep_kind=db", 2}, {"&status=error", 1}, {"&status=ok", 3}, {"&service=inventory", 1},
			{"&name=" + url.QueryEscape("order"), 3}, {"&min_duration_ms=50", 2}, {"&path=" + url.QueryEscape("/orders/{id}") + "&method=get", 4},
			{"&env=staging", 0},
		} {
			if out := read(t, mine.ReadKey, c.query); out.Total != c.want || len(out.Spans) != int(c.want) {
				t.Fatalf("%s: %d spans (%d listed), want %d", c.query, out.Total, len(out.Spans), c.want)
			}
		}
		if out := read(t, mine.ReadKey, "&status=error"); !out.Spans[0].Error || out.Spans[0].Name != "SELECT order_items" {
			t.Fatalf("the failed span: %+v", out.Spans[0])
		}
	})

	t.Run("paging", func(t *testing.T) {
		for _, sort := range []string{"latest", "slowest"} {
			seen := map[string]bool{}
			cursor := ""
			for page := 0; page < 5; page++ {
				q := "&limit=3&sort=" + sort
				if cursor != "" {
					q += "&cursor=" + url.QueryEscape(cursor)
				}
				out := read(t, mine.ReadKey, q)
				for _, r := range out.Spans {
					if seen[r.SpanID] {
						t.Fatalf("%s: span %s on two pages", sort, r.SpanID)
					}
					seen[r.SpanID] = true
				}
				if cursor = out.NextCursor; cursor == "" {
					break
				}
			}
			if len(seen) != 4 {
				t.Fatalf("%s: pages hold %d spans, want 4", sort, len(seen))
			}
		}
		var bad struct{}
		if code := get(mine.ReadKey, "/api/v1/spans?range=1h&cursor=nope", &bad); code != http.StatusUnprocessableEntity {
			t.Fatalf("bad cursor: status %d, want 422", code)
		}
	})

	t.Run("timeline", func(t *testing.T) {
		var out struct {
			Buckets []struct {
				Spans  uint64 `json:"spans"`
				OK     uint64 `json:"ok"`
				Failed uint64 `json:"failed"`
			} `json:"buckets"`
			Total  uint64  `json:"total"`
			Failed uint64  `json:"failed"`
			P95Ms  float64 `json:"p95_ms"`
		}
		// The status filter is left out, so both counts stay.
		if code := get(mine.ReadKey, "/api/v1/spans/timeline?range=1h&status=error", &out); code != http.StatusOK {
			t.Fatalf("timeline: status %d", code)
		}
		if out.Total != 4 || out.Failed != 1 || out.P95Ms < 60 {
			t.Fatalf("totals: %d spans, %d failed, p95 %v", out.Total, out.Failed, out.P95Ms)
		}
		var sum uint64
		for _, b := range out.Buckets {
			if b.OK+b.Failed != b.Spans {
				t.Fatalf("bucket: %d ok + %d failed != %d", b.OK, b.Failed, b.Spans)
			}
			sum += b.Spans
		}
		if sum != 4 {
			t.Fatalf("buckets hold %d spans, want 4", sum)
		}
	})

	t.Run("tenancy", func(t *testing.T) {
		if out := read(t, theirs.ReadKey, ""); out.Total != 1 || out.Spans[0].Name != "GET /secret" {
			t.Fatalf("their spans: %d", out.Total)
		}
		if out := read(t, mine.ReadKey, "&service=other"); out.Total != 0 {
			t.Fatalf("their span showed in mine")
		}
	})
}
