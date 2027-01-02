//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestTraceRequestsInStartOrder checks that a trace is named after the request
// that started it. The SDKs stamp a request when its response is done, so the
// inner call (orders asking auth who the customer is) is stamped first.
func TestTraceRequestsInStartOrder(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	ins := pipeline.ClickHouseInserters(conn)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)
	trace := fmt.Sprintf("%032x", 0xc0de)

	span := func(spanID, parent, service, method, path string, offset, ms float64) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(offset * float64(time.Millisecond))), TraceID: trace, SpanID: spanID, ParentSpanID: parent,
			Name: method + " " + path, Kind: "server", ServiceName: service, DurationMs: ms, Status: "ok",
			RootMethod: "POST", RootPath: "/checkout", Attribution: "request"}
	}
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		span("outer", "", "orders", "POST", "/checkout", 0, 50),
		span("inner", "outer", "auth", "GET", "/auth/me", 10, 20),
	}); err != nil {
		t.Fatal(err)
	}
	// Stamped at the end: the inner request's stamp (30 ms) is before the outer's (50 ms).
	req := func(spanID, method, path string, status uint16, end, ms float64) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(end * float64(time.Millisecond))), Method: method, Path: path, RawPath: path,
			StatusCode: status, ResponseTimeMs: ms, ConsumerID: "acme", TraceID: trace, SpanID: spanID, Sampled: true}
	}
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		req("inner", "GET", "/auth/me", 200, 30, 20),
		req("outer", "POST", "/checkout", 500, 50, 50),
	}); err != nil {
		t.Fatal(err)
	}

	var out struct {
		Attribution struct {
			Method string `json:"method"`
			Path   string `json:"path"`
		} `json:"attribution"`
		Requests []struct {
			Path string `json:"path"`
		} `json:"requests"`
	}
	if code := get(mine.ReadKey, "/api/v1/traces/"+trace, &out); code != http.StatusOK {
		t.Fatalf("trace: status %d", code)
	}
	if got := out.Attribution.Method + " " + out.Attribution.Path; got != "POST /checkout" {
		t.Errorf("trace named %q, want POST /checkout", got)
	}
	if len(out.Requests) != 2 || out.Requests[0].Path != "/checkout" || out.Requests[1].Path != "/auth/me" {
		t.Errorf("requests %+v, want /checkout then /auth/me", out.Requests)
	}
}
