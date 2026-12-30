//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestTraceShapes checks the trace list's mini timelines: each trace asked for
// answers its spans by start relative to the first one, a long trace is cut
// to max_spans with its root kept, and another project's traces are absent.
func TestTraceShapes(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	id := func(n int) string { return fmt.Sprintf("%032x", 0x5e0+n) }
	span := func(trace, spanID, parent, service string, offset time.Duration, ms float64, status string) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at.Add(offset),
			TraceID: trace, SpanID: spanID, ParentSpanID: parent, Name: "work " + spanID, Kind: "internal", ServiceName: service,
			DurationMs: ms, Status: status}
	}
	// Trace 1: a root and two children, the second failed and in another service.
	rows := []pipeline.SpanRow{
		span(id(1), "a000000000000001", "", "storefront", 0, 100, "ok"),
		span(id(1), "a000000000000003", "a000000000000001", "inventory", 40*time.Millisecond, 70, "error"),
		span(id(1), "a000000000000002", "a000000000000001", "storefront", 10*time.Millisecond, 20, "ok"),
	}
	// Trace 2: a child that starts before its root's row, then five more children.
	rows = append(rows, span(id(2), "b000000000000000", "", "storefront", 5*time.Millisecond, 50, "ok"))
	for i := 1; i <= 5; i++ {
		rows = append(rows, span(id(2), fmt.Sprintf("b00000000000000%d", i), "b000000000000000", "storefront", time.Duration(i)*time.Millisecond, 1, "ok"))
	}
	foreign := span("ffffffffffffffffffffffffffffffff", "c000000000000001", "", "theirs", 0, 10, "ok")
	foreign.ProjectID, foreign.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, append(rows, foreign)); err != nil {
		t.Fatal(err)
	}

	type shapes struct {
		Traces []struct {
			TraceID    string  `json:"trace_id"`
			DurationMs float64 `json:"duration_ms"`
			Truncated  bool    `json:"truncated"`
			Spans      []struct {
				SpanID   string  `json:"span_id"`
				ParentID string  `json:"parent_id"`
				Service  string  `json:"service"`
				AppID    string  `json:"app_id"`
				StartMs  float64 `json:"start_ms"`
				Error    bool    `json:"error"`
			} `json:"spans"`
		} `json:"traces"`
	}
	read := func(t *testing.T, key, query string, want int) shapes {
		t.Helper()
		var out shapes
		if code := get(key, "/api/v1/traces/shapes?range=1h"+query, &out); code != want {
			t.Fatalf("shapes%s: status %d, want %d", query, code, want)
		}
		return out
	}

	t.Run("spans by start", func(t *testing.T) {
		out := read(t, mine.ReadKey, "&trace_id="+id(1)+"&trace_id=0000000000000000000000000000dead", http.StatusOK)
		if len(out.Traces) != 1 || out.Traces[0].TraceID != id(1) {
			t.Fatalf("traces: %+v, want only %s", out.Traces, id(1))
		}
		tr := out.Traces[0]
		if tr.DurationMs != 110 || tr.Truncated {
			t.Fatalf("trace: %v ms truncated=%v, want 110 ms, whole", tr.DurationMs, tr.Truncated)
		}
		want := []struct {
			id      string
			start   float64
			service string
			failed  bool
		}{{"a000000000000001", 0, "storefront", false}, {"a000000000000002", 10, "storefront", false}, {"a000000000000003", 40, "inventory", true}}
		if len(tr.Spans) != len(want) {
			t.Fatalf("spans: %+v", tr.Spans)
		}
		for i, w := range want {
			s := tr.Spans[i]
			if s.SpanID != w.id || s.StartMs != w.start || s.Service != w.service || s.Error != w.failed || s.AppID != mine.AppID.String() {
				t.Fatalf("span %d: %+v, want %+v", i, s, w)
			}
		}
	})

	t.Run("cut to max_spans with the root kept", func(t *testing.T) {
		out := read(t, mine.ReadKey, "&max_spans=3&trace_id="+id(2), http.StatusOK)
		if len(out.Traces) != 1 {
			t.Fatalf("traces: %+v", out.Traces)
		}
		tr := out.Traces[0]
		if !tr.Truncated || len(tr.Spans) != 3 {
			t.Fatalf("truncated=%v with %d spans, want a cut trace of 3", tr.Truncated, len(tr.Spans))
		}
		root := false
		for i, s := range tr.Spans {
			root = root || s.ParentID == ""
			if i > 0 && s.StartMs < tr.Spans[i-1].StartMs {
				t.Fatalf("spans out of order: %+v", tr.Spans)
			}
		}
		if !root {
			t.Fatalf("the root was cut: %+v", tr.Spans)
		}
	})

	t.Run("another project's trace is absent", func(t *testing.T) {
		if out := read(t, mine.ReadKey, "&trace_id=ffffffffffffffffffffffffffffffff", http.StatusOK); len(out.Traces) != 0 {
			t.Fatalf("their trace answered: %+v", out.Traces)
		}
	})

	t.Run("bad ids", func(t *testing.T) {
		read(t, mine.ReadKey, "&trace_id=nothex", http.StatusUnprocessableEntity)
		read(t, mine.ReadKey, "", http.StatusUnprocessableEntity)
	})
}
