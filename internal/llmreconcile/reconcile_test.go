package llmreconcile

import (
	"context"
	"errors"
	"fmt"
	"syscall"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

var (
	edgeApp = uuid.MustParse("22222222-2222-4222-8222-000000000001")
	llmApp  = uuid.MustParse("22222222-2222-4222-8222-000000000002")
	t0      = time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
)

func pending(app uuid.UUID, parent string, at time.Time) pipeline.LlmPendingRow {
	return pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{AppID: app, TraceID: "t1", SpanID: "c1", Timestamp: at,
		RequestModel: "gpt-4o", Attribution: "none", CaptureLayer: "otel"}, ParentSpanID: parent}
}

// A microservice trace: the edge request (app 1) calls service B (app 2),
// whose request runs an agent that makes the call.
func microservices() *trace {
	edge := request{spanID: "s1", method: "GET", path: "/edge", consumerID: "acme", appID: edgeApp, at: t0, durationMs: 5000}
	svc := request{spanID: "s3", method: "POST", path: "/summarize", appID: llmApp, at: t0.Add(10 * time.Millisecond), durationMs: 3000}
	return &trace{
		requests: []request{edge, svc},
		bySpan:   map[string]request{"s1": edge, "s3": svc},
		spans: map[string]span{
			"s1": {}, "s2": {parent: "s1"}, "s3": {parent: "s2"},
			"s4": {parent: "s3", kind: "agent", agent: "planner"}, "s5": {parent: "s4", kind: "tool", agent: "planner"},
		},
	}
}

func TestLinkNearestRequestAndRoot(t *testing.T) {
	row, _, ok, _ := link(pending(llmApp, "s5", t0.Add(time.Second)), microservices())
	if !ok || row.Attribution != "request" || row.Method != "POST" || row.Path != "/summarize" || row.ConsumerID != "" ||
		row.RootEndpoint != "GET /edge" || row.AgentName != "planner" {
		t.Fatalf("row = %+v", row)
	}
	// The edge's own call: its request is the root, so no root endpoint.
	row, _, ok, _ = link(pending(edgeApp, "s1", t0.Add(time.Second)), microservices())
	if !ok || row.Path != "/edge" || row.ConsumerID != "acme" || row.RootEndpoint != "" || row.AgentName != "" {
		t.Fatalf("edge row = %+v", row)
	}
}

// TestLinkNeedsProof: without the span tree a call links only to a request
// of its own app that was running when it started, and never takes a root
// endpoint or another app's consumer.
func TestLinkNeedsProof(t *testing.T) {
	tr := microservices()
	tr.spans = map[string]span{} // spans sampled out
	row, _, ok, open := link(pending(llmApp, "unknown", t0.Add(time.Second)), tr)
	if !ok || row.Path != "/summarize" || row.Attribution != "request" || row.RootEndpoint != "" || !open {
		t.Fatalf("running request = %+v open %v", row, open)
	}
	if row, _, ok, _ := link(pending(llmApp, "", t0.Add(time.Minute)), tr); ok || row.ConsumerID != "" || row.Attribution != "none" {
		t.Fatalf("after the request = %+v", row)
	}
	if row, _, ok, _ := link(pending(uuid.New(), "", t0.Add(time.Second)), tr); ok || row.ConsumerID != "" || row.Path != "" {
		t.Fatalf("other app = %+v", row)
	}
	if row, _, ok, _ := link(pending(llmApp, "", t0), nil); ok || row.Attribution != "none" {
		t.Fatalf("no trace = %+v", row)
	}
	tr.spans = map[string]span{"a": {parent: "b"}, "b": {parent: "a"}}
	if _, ok, _ := tr.requestAbove("a"); ok {
		t.Fatal("cycle found a request")
	}
}

// TestLinkTruncatedRequests (review item 6): when a trace's requests were cut
// at the per-trace cap, a call links only through the span tree.
func TestLinkTruncatedRequests(t *testing.T) {
	tr := microservices()
	tr.spans, tr.reqsTruncated = map[string]span{}, true
	if row, _, ok, _ := link(pending(llmApp, "", t0.Add(time.Second)), tr); ok || row.ConsumerID != "" {
		t.Fatalf("truncated = %+v; want no link without the tree", row)
	}
	tr = microservices()
	tr.reqsTruncated = true
	if row, _, ok, _ := link(pending(llmApp, "s5", t0.Add(time.Second)), tr); !ok || row.Path != "/summarize" {
		t.Fatalf("tree link = %+v", row)
	}
}

func TestLinkReusedTraceID(t *testing.T) {
	a := request{spanID: "ra", method: "POST", path: "/chat", consumerID: "alice", appID: llmApp, at: t0, durationMs: 100}
	b := request{spanID: "rb", method: "POST", path: "/chat", consumerID: "bob", appID: llmApp, at: t0.Add(time.Hour), durationMs: 100}
	tr := &trace{requests: []request{a, b}, bySpan: map[string]request{"ra": a, "rb": b}, spans: map[string]span{}}
	for _, tc := range []struct {
		at   time.Time
		want string
	}{{t0.Add(50 * time.Millisecond), "alice"}, {t0.Add(time.Hour + 50*time.Millisecond), "bob"}, {t0.Add(30 * time.Minute), ""}} {
		row, _, ok, _ := link(pending(llmApp, "", tc.at), tr)
		if row.ConsumerID != tc.want || ok != (tc.want != "") {
			t.Errorf("call at %v: consumer %q linked %v, want %q", tc.at, row.ConsumerID, ok, tc.want)
		}
	}
}

// TestReady (review item 8): an unlinked call waits Timeout after it ended
// or arrived, whichever is later, and up to OpenCap from its start while a
// span above it is still open; a linked one until LinkGrace after its
// request ended.
func TestReady(t *testing.T) {
	c := pendingRow{LlmPendingRow: pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{Timestamp: t0, DurationMs: 20 * 60 * 1000},
		ReceivedAt: t0.Add(time.Minute)}}
	for _, tc := range []struct {
		name   string
		linked bool
		open   bool
		at     time.Duration
		want   bool
	}{
		{"a 20-minute stream, 11 min after it arrived", false, false, 11 * time.Minute, false},
		{"10 min after the stream ended", false, false, 30 * time.Minute, true},
		{"open parent at 31 min", false, true, 31 * time.Minute, false},
		{"open parent at the cap", false, true, OpenCap, true},
		{"linked, request still in its grace", true, false, 30 * time.Second, false},
		{"linked, past the grace", true, false, 2 * time.Minute, true},
	} {
		req := request{at: t0, durationMs: 1000}
		if got := ready(c, req, tc.linked, tc.open, t0.Add(tc.at)); got != tc.want {
			t.Errorf("%s: ready = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestStoredCallsContains(t *testing.T) {
	have := newStoredCalls()
	have.add(stored{traceID: "t1", spanID: "l1", responseID: "chatcmpl-1", requestModel: "gpt-4o",
		responseModel: "gpt-4o-2024-08-06", layer: "client", at: t0})
	have.add(stored{traceID: "t1", spanID: "o1", requestModel: "text-embedding-3-small", layer: "otel", at: t0})
	c := func(trace, span, resp, model string, d time.Duration) pipeline.LlmPendingRow {
		return pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{TraceID: trace, SpanID: span, ResponseID: resp,
			ResponseModel: model, Timestamp: t0.Add(d), CaptureLayer: "otel"}}
	}
	for _, tc := range []struct {
		name string
		call pipeline.LlmPendingRow
		want bool
	}{
		{"same span", c("t1", "l1", "", "", time.Hour), true},
		{"same response id in the trace", c("t1", "x", "chatcmpl-1", "other", time.Hour), true},
		{"a reused response id on another trace", c("t2", "x", "chatcmpl-1", "gpt-4o", 0), false},
		{"no id, same model, 80ms apart", c("t1", "x", "", "gpt-4o", 80*time.Millisecond), false},
		{"no id, other model", c("t1", "x", "", "claude-sonnet-4-5", time.Millisecond), false},
		{"a different response id", c("t1", "x", "chatcmpl-2", "gpt-4o", time.Millisecond), false},
		{"otel vs otel, same model, same ms", c("t1", "x", "", "text-embedding-3-small", 0), false},
		{"no id, same model as the SDK's within 50ms", c("t1", "x", "", "gpt-4o-2024-08-06", 30*time.Millisecond), true},
		// Review item 10: the SDK call was consumed by the previous match.
		{"a second span for the same SDK call", c("t1", "y", "", "gpt-4o", -40*time.Millisecond), false},
	} {
		if got := have.contains(tc.call); got != tc.want {
			t.Errorf("%s: contains = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// TestParallelTwinsPairOneToOne (item 10): N parallel same-model SDK calls
// and their N spans pair one to one; an N+1th span is a call of its own.
func TestParallelTwinsPairOneToOne(t *testing.T) {
	have := newStoredCalls()
	for i := range 4 {
		have.add(stored{traceID: "t1", spanID: fmt.Sprint("sdk", i), requestModel: "text-embedding-3-small", layer: "client",
			at: t0.Add(time.Duration(i) * time.Millisecond)})
	}
	dups := 0
	for i := range 5 {
		if have.contains(pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{TraceID: "t1", SpanID: fmt.Sprint("span", i),
			RequestModel: "text-embedding-3-small", Timestamp: t0.Add(time.Duration(i) * time.Millisecond), CaptureLayer: "otel"}}) {
			dups++
		}
	}
	if dups != 4 {
		t.Fatalf("twins = %d, want 4 (the fifth span is its own call)", dups)
	}
}

func TestIsInfra(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{&clickhouse.Exception{Code: 252, Message: "Too many parts"}, true},
		{fmt.Errorf("insert: %w", &clickhouse.Exception{Code: 159}), true},
		{fmt.Errorf("read: %w", context.DeadlineExceeded), true},
		{syscall.ECONNREFUSED, true},
		{clickhouse.ErrAcquireConnTimeout, true},
		{&clickhouse.Exception{Code: 27, Message: "Cannot parse input"}, false},
		{errors.New("append row 3: converting"), false},
	} {
		if got := isInfra(tc.err); got != tc.want {
			t.Errorf("%v: infra = %v, want %v", tc.err, got, tc.want)
		}
	}
}

func TestChunks(t *testing.T) {
	ids := make([]string, 1201)
	got := chunks(ids, 500)
	if len(got) != 3 || len(got[0]) != 500 || len(got[2]) != 201 || chunks([]string(nil), 500) != nil {
		t.Fatalf("chunks = %d", len(got))
	}
}
