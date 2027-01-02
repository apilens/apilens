//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestTraceTimeline checks the trace list's chart: stored traces counted per
// time bucket by start, ok and failed, the window's totals and percentiles,
// the list's filters, and that another project's traces never count.
func TestTraceTimeline(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)

	id := func(n int) string { return fmt.Sprintf("%032x", 0xd0+n) }
	root := func(trace string, ms float64, status string) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			TraceID: trace, SpanID: "root" + trace[28:], Name: "GET /orders/{id}", Kind: "server", ServiceName: "storefront",
			DurationMs: ms, Status: status, RootMethod: "GET", RootPath: "/orders/{id}", Attribution: "request"}
	}
	// Three ok traces and one failed one in my project; one failed in theirs.
	spans := []pipeline.SpanRow{root(id(1), 10, "ok"), root(id(2), 20, "ok"), root(id(3), 30, "ok"), root(id(4), 900, "error")}
	foreign := root("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", 50, "error")
	foreign.ProjectID, foreign.AppID = theirs.ProjectID, theirs.AppID
	if err := ins.Spans(ctx, append(spans, foreign)); err != nil {
		t.Fatal(err)
	}

	type timeline struct {
		BucketSeconds int `json:"bucket_seconds"`
		Buckets       []struct {
			TS     time.Time `json:"ts"`
			Traces uint64    `json:"traces"`
			OK     uint64    `json:"ok"`
			Failed uint64    `json:"failed"`
		} `json:"buckets"`
		Total  uint64  `json:"total"`
		Failed uint64  `json:"failed"`
		P50Ms  float64 `json:"p50_ms"`
		P95Ms  float64 `json:"p95_ms"`
	}
	read := func(t *testing.T, key, query string) timeline {
		t.Helper()
		var out timeline
		if code := get(key, "/api/v1/traces/timeline?range=1h"+query, &out); code != http.StatusOK {
			t.Fatalf("timeline%s: status %d", query, code)
		}
		return out
	}

	t.Run("buckets", func(t *testing.T) {
		out := read(t, mine.ReadKey, "")
		if out.Total != 4 || out.Failed != 1 {
			t.Fatalf("totals: %d traces, %d failed; want 4 and 1", out.Total, out.Failed)
		}
		if out.BucketSeconds <= 0 || len(out.Buckets) < 2 {
			t.Fatalf("buckets: %d of %ds, want the whole hour", len(out.Buckets), out.BucketSeconds)
		}
		var sum, ok, failed uint64
		hit := 0
		for i, b := range out.Buckets {
			if i > 0 && !b.TS.After(out.Buckets[i-1].TS) {
				t.Fatalf("bucket %d is not after the one before it", i)
			}
			if b.OK+b.Failed != b.Traces {
				t.Fatalf("bucket %s: %d ok + %d failed != %d", b.TS, b.OK, b.Failed, b.Traces)
			}
			sum, ok, failed = sum+b.Traces, ok+b.OK, failed+b.Failed
			if b.Traces > 0 {
				hit++
				if at.Before(b.TS) || !at.Before(b.TS.Add(time.Duration(out.BucketSeconds)*time.Second)) {
					t.Fatalf("traces counted in bucket %s, but they started at %s", b.TS, at)
				}
			}
		}
		if sum != 4 || ok != 3 || failed != 1 || hit != 1 {
			t.Fatalf("buckets hold %d traces (%d ok, %d failed) in %d buckets; want 4 (3, 1) in 1", sum, ok, failed, hit)
		}
		if out.P50Ms < 10 || out.P50Ms > 30 || out.P95Ms < 30 || out.P95Ms > 900 {
			t.Fatalf("percentiles: p50 %v, p95 %v", out.P50Ms, out.P95Ms)
		}
	})

	t.Run("filters", func(t *testing.T) {
		if out := read(t, mine.ReadKey, "&status=error"); out.Total != 1 || out.Failed != 1 {
			t.Fatalf("status=error: %d traces, %d failed", out.Total, out.Failed)
		}
		if out := read(t, mine.ReadKey, "&min_duration_ms=25"); out.Total != 2 {
			t.Fatalf("min_duration_ms=25: %d traces, want 2", out.Total)
		}
		if out := read(t, mine.ReadKey, "&env=staging"); out.Total != 0 || out.P50Ms != 0 || len(out.Buckets) == 0 {
			t.Fatalf("env=staging: %d traces, p50 %v, %d buckets; want none, 0, every bucket", out.Total, out.P50Ms, len(out.Buckets))
		}
	})

	t.Run("tenancy", func(t *testing.T) {
		if out := read(t, theirs.ReadKey, ""); out.Total != 1 || out.Failed != 1 {
			t.Fatalf("their timeline: %d traces, %d failed; want only their 1", out.Total, out.Failed)
		}
	})
}
