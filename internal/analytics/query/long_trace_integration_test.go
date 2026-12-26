//go:build integration

package query_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

// longTraceSpan is one span of the synthetic trace, as an SDK posts it.
type longTraceSpan struct {
	ProjectSlug  string            `json:"project_slug"`
	AppID        string            `json:"app_id"`
	Environment  string            `json:"environment"`
	Timestamp    string            `json:"timestamp"`
	TraceID      string            `json:"trace_id"`
	SpanID       string            `json:"span_id"`
	ParentSpanID string            `json:"parent_span_id,omitempty"`
	Name         string            `json:"name"`
	Kind         string            `json:"kind"`
	ServiceName  string            `json:"service_name"`
	DurationMs   float64           `json:"duration_ms"`
	Status       string            `json:"status"`
	Attributes   map[string]string `json:"attributes"`
	RootMethod   string            `json:"root_method"`
	RootPath     string            `json:"root_path"`
	Attribution  string            `json:"attribution"`
}

// longTrace builds a trace of n spans: a server span and under it a tree
// four wide (depth 7 at 12000 spans), each span 1 ms after the one before.
// Leaves are database calls. Span i has id i+1 and parent (i-1)/4.
func longTrace(traceID string, n int, start time.Time) []longTraceSpan {
	spans := make([]longTraceSpan, n)
	for i := range spans {
		sp := longTraceSpan{
			ProjectSlug: "shop", AppID: "storefront", Environment: "production",
			Timestamp: start.Add(time.Duration(i) * time.Millisecond).Format(time.RFC3339Nano),
			TraceID:   traceID, SpanID: fmt.Sprintf("%016x", i+1),
			Name: fmt.Sprintf("step %d", i), Kind: "internal", ServiceName: "storefront",
			DurationMs: float64(n-i) + 0.25, Status: "ok",
			Attributes: map[string]string{"code.function": fmt.Sprintf("build_report_%d", i%50), "step.index": fmt.Sprint(i)},
			RootMethod: "GET", RootPath: "/reports/{id}", Attribution: "request",
		}
		switch {
		case i == 0:
			sp.Name, sp.Kind = "GET /reports/{id}", "server"
		case 4*i+1 >= n: // a leaf
			sp.ParentSpanID = fmt.Sprintf("%016x", (i-1)/4+1)
			sp.Name, sp.Kind, sp.DurationMs = "SELECT report_rows", "client", 0.75
			sp.Attributes["db.system"] = "postgresql"
			sp.Attributes["db.statement"] = "SELECT * FROM report_rows WHERE report_id = $1 AND page = $2"
		default:
			sp.ParentSpanID = fmt.Sprintf("%016x", (i-1)/4+1)
		}
		spans[i] = sp
	}
	return spans
}

// TestLongTraceEndToEnd sends traces of 500, 2000 and 12000 spans the way
// an SDK does (POST /v1/traces, 500 spans a batch, out of order), through
// the real edge and batching sink into ClickHouse, and reads each back from
// GET /api/v1/traces/{id}. Nothing may be lost or reparented on the way; a
// trace over the 10000 span limit answers its oldest 10000 and says so.
func TestLongTraceEndToEnd(t *testing.T) {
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
	q := db.New(pool)
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)

	// Ingest: the edge on the batching sink, acknowledging after the flush.
	sink := pipeline.NewDirectSink(config.SinkConfig{
		Ack: "flush", BatchSize: 5000, FlushInterval: 200 * time.Millisecond, QueueSize: 100000,
		InsertTimeout: 30 * time.Second, RetryWindow: 30 * time.Second,
	}, pipeline.ClickHouseInserters(conn), quiet, pipeline.NewMetrics(prometheus.NewRegistry()))
	sinkCtx, stopSink := context.WithCancel(ctx)
	sinkDone := make(chan struct{})
	go func() { defer close(sinkDone); _ = sink.Run(sinkCtx) }()
	t.Cleanup(func() { stopSink(); <-sinkDone })
	edge := ingest.New(verifier, catalog.NewAppResolver(q, time.Minute), sink,
		config.IngestConfig{MaxBodyBytes: 4 << 20, MaxRecordsPerRequest: 1000}, quiet, nil)
	mux := http.NewServeMux()
	edge.Register(mux)
	ingestSrv := httptest.NewServer(mux)
	t.Cleanup(ingestSrv.Close)

	// Read: the query API.
	srv := server.New(config.ServerConfig{}, quiet, prometheus.NewRegistry())
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q), nil)
	readSrv := httptest.NewServer(srv.Handler())
	t.Cleanup(readSrv.Close)

	post := func(path string, body any) {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ingestSrv.URL+path, bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-Key", mine.APIKey)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		answer, _ := io.ReadAll(resp.Body)
		var got struct {
			Accepted int `json:"accepted"`
			Invalid  int `json:"invalid"`
		}
		_ = json.Unmarshal(answer, &got)
		want := 1
		if b, ok := body.(map[string]any); ok {
			if s, ok := b["spans"].([]longTraceSpan); ok {
				want = len(s)
			}
		}
		if resp.StatusCode != http.StatusOK || got.Accepted != want || got.Invalid != 0 {
			t.Fatalf("POST %s: %d %s, want %d accepted", path, resp.StatusCode, answer, want)
		}
	}

	type traceBody struct {
		Spans []struct {
			SpanID       string            `json:"span_id"`
			ParentSpanID string            `json:"parent_span_id"`
			Name         string            `json:"name"`
			Kind         string            `json:"kind"`
			Start        time.Time         `json:"start"`
			DurationMs   float64           `json:"duration_ms"`
			Attributes   map[string]string `json:"attributes"`
		} `json:"spans"`
		Requests []struct {
			Method string `json:"method"`
			Path   string `json:"path"`
		} `json:"requests"`
		Truncated   bool `json:"truncated"`
		Attribution struct {
			Kind   string `json:"kind"`
			Method string `json:"method"`
			Path   string `json:"path"`
		} `json:"attribution"`
	}

	const limit = 10000
	for _, n := range []int{500, 2000, 12000} {
		traceID := fmt.Sprintf("a%031d", n)
		t.Run(fmt.Sprintf("%d spans", n), func(t *testing.T) {
			start := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Millisecond)
			spans := longTrace(traceID, n, start)

			post("/v1/requests", map[string]any{"requests": []map[string]any{{
				"project_slug": "shop", "app_id": "storefront", "environment": "production",
				"timestamp": start.Format(time.RFC3339Nano), "method": "GET", "path": "/reports/{id}", "raw_path": "/reports/7",
				"status_code": 200, "response_time_ms": float64(n) + 0.25, "trace_id": traceID, "span_id": spans[0].SpanID,
			}}})
			// An SDK flushes spans as they end: children before parents, in no order the tree gives.
			sent := append([]longTraceSpan(nil), spans...)
			rand.New(rand.NewSource(int64(n))).Shuffle(len(sent), func(i, j int) { sent[i], sent[j] = sent[j], sent[i] })
			sendStart := time.Now()
			for i := 0; i < len(sent); i += 500 {
				post("/v1/traces", map[string]any{"spans": sent[i:min(i+500, len(sent))]})
			}
			sendTook := time.Since(sendStart)

			var stored, distinct uint64
			if err := conn.QueryRow(ctx, `SELECT count(), uniqExact(span_id) FROM api_spans WHERE project_id = ? AND trace_id = ?`,
				mine.ProjectID, traceID).Scan(&stored, &distinct); err != nil {
				t.Fatal(err)
			}
			if stored != uint64(n) || distinct != uint64(n) {
				t.Fatalf("stored %d spans (%d distinct), want %d", stored, distinct, n)
			}

			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, readSrv.URL+"/api/v1/traces/"+traceID, nil)
			req.Header.Set("Authorization", "Bearer "+mine.ReadKey)
			readStart := time.Now()
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			readTook := time.Since(readStart)
			if err != nil || resp.StatusCode != http.StatusOK {
				t.Fatalf("GET trace: %d %v %.300s", resp.StatusCode, err, raw)
			}
			var tr traceBody
			if err := json.Unmarshal(raw, &tr); err != nil {
				t.Fatal(err)
			}
			// The fields the trace page reads are always in the answer;
			// performance_issues is a list (empty until the trace is scanned), never null.
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(raw, &fields); err != nil {
				t.Fatal(err)
			}
			for _, f := range []string{"requests", "attribution", "performance_issues", "truncated"} {
				if _, ok := fields[f]; !ok {
					t.Errorf("answer has no %s field", f)
				}
			}
			if pi := string(fields["performance_issues"]); len(pi) == 0 || pi[0] != '[' {
				t.Errorf("performance_issues = %s, want a list", pi)
			}
			t.Logf("%d spans: ingest %s in %d batches, read %s, response %.1f MB, returned %d, truncated %v",
				n, sendTook.Round(time.Millisecond), (n+499)/500, readTook.Round(time.Millisecond), float64(len(raw))/(1<<20), len(tr.Spans), tr.Truncated)

			want := min(n, limit)
			if len(tr.Spans) != want || tr.Truncated != (n > limit) {
				t.Fatalf("returned %d spans truncated=%v, want %d truncated=%v", len(tr.Spans), tr.Truncated, want, n > limit)
			}
			// Oldest first, so span k of the answer is span k of the trace, whole.
			seen := make(map[string]bool, len(tr.Spans))
			for k, got := range tr.Spans {
				exp := spans[k]
				if got.SpanID != exp.SpanID || got.ParentSpanID != exp.ParentSpanID || got.Name != exp.Name || got.Kind != exp.Kind ||
					got.DurationMs != exp.DurationMs || !got.Start.Equal(start.Add(time.Duration(k)*time.Millisecond)) {
					t.Fatalf("span %d = %+v, want %+v", k, got, exp)
				}
				for key, value := range exp.Attributes {
					if got.Attributes[key] != value {
						t.Fatalf("span %d attribute %s = %q, want %q", k, key, got.Attributes[key], value)
					}
				}
				seen[got.SpanID] = true
			}
			if len(seen) != want {
				t.Fatalf("%d distinct span ids in the answer, want %d", len(seen), want)
			}
			roots, orphans := 0, 0
			for _, got := range tr.Spans {
				switch {
				case got.ParentSpanID == "":
					roots++
				case !seen[got.ParentSpanID]:
					orphans++
				}
			}
			if roots != 1 || orphans != 0 {
				t.Errorf("%d roots and %d spans whose parent is missing, want 1 and 0", roots, orphans)
			}
			if len(tr.Requests) != 1 || tr.Requests[0].Path != "/reports/{id}" {
				t.Errorf("requests = %+v", tr.Requests)
			}
			if tr.Attribution.Kind != "request" || tr.Attribution.Method != "GET" || tr.Attribution.Path != "/reports/{id}" {
				t.Errorf("attribution = %+v", tr.Attribution)
			}
		})
	}
}
