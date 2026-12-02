package llmreconcile

import (
	"testing"
	"time"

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
	row, _, ok := link(pending(llmApp, "s5", t0.Add(time.Second)), microservices())
	if !ok || row.Attribution != "request" || row.Method != "POST" || row.Path != "/summarize" || row.ConsumerID != "" ||
		row.RootEndpoint != "GET /edge" || row.AgentName != "planner" {
		t.Fatalf("row = %+v", row)
	}
	// The edge's own call: its request is the root, so no root endpoint.
	row, _, ok = link(pending(edgeApp, "s1", t0.Add(time.Second)), microservices())
	if !ok || row.Path != "/edge" || row.ConsumerID != "acme" || row.RootEndpoint != "" || row.AgentName != "" {
		t.Fatalf("edge row = %+v", row)
	}
}

// TestLinkNeedsProof: without the span tree a call links only to a request
// of its own app that was running when it started, and never takes a root
// endpoint or another app's consumer (review item 9).
func TestLinkNeedsProof(t *testing.T) {
	tr := microservices()
	tr.spans = map[string]span{} // spans sampled out
	row, _, ok := link(pending(llmApp, "unknown", t0.Add(time.Second)), tr)
	if !ok || row.Path != "/summarize" || row.Attribution != "request" || row.RootEndpoint != "" {
		t.Fatalf("running request = %+v", row)
	}
	// After the request ended: no proof.
	if row, _, ok := link(pending(llmApp, "", t0.Add(time.Minute)), tr); ok || row.ConsumerID != "" || row.Attribution != "none" {
		t.Fatalf("after the request = %+v", row)
	}
	// An app with no request in the trace: the edge's consumer is not taken.
	if row, _, ok := link(pending(uuid.New(), "", t0.Add(time.Second)), tr); ok || row.ConsumerID != "" || row.Path != "" {
		t.Fatalf("other app = %+v", row)
	}
	if row, _, ok := link(pending(llmApp, "", t0), nil); ok || row.Attribution != "none" {
		t.Fatalf("no trace = %+v", row)
	}
	// A cycle in the stored parents does not hang.
	tr.spans = map[string]span{"a": {parent: "b"}, "b": {parent: "a"}}
	if _, ok := tr.requestAbove("a"); ok {
		t.Fatal("cycle found a request")
	}
}

// TestLinkReusedTraceID: a client that reuses one trace id across two
// consumers' requests: each call goes to the request it ran in, and a call
// between them to neither.
func TestLinkReusedTraceID(t *testing.T) {
	a := request{spanID: "ra", method: "POST", path: "/chat", consumerID: "alice", appID: llmApp, at: t0, durationMs: 100}
	b := request{spanID: "rb", method: "POST", path: "/chat", consumerID: "bob", appID: llmApp, at: t0.Add(time.Hour), durationMs: 100}
	tr := &trace{requests: []request{a, b}, bySpan: map[string]request{"ra": a, "rb": b}, spans: map[string]span{}}
	for _, tc := range []struct {
		at   time.Time
		want string
	}{{t0.Add(50 * time.Millisecond), "alice"}, {t0.Add(time.Hour + 50*time.Millisecond), "bob"}, {t0.Add(30 * time.Minute), ""}} {
		row, _, ok := link(pending(llmApp, "", tc.at), tr)
		if row.ConsumerID != tc.want || ok != (tc.want != "") {
			t.Errorf("call at %v: consumer %q linked %v, want %q", tc.at, row.ConsumerID, ok, tc.want)
		}
	}
}

func TestStoredCallsContains(t *testing.T) {
	have := newStoredCalls()
	have.add(stored{traceID: "t1", spanID: "l1", responseID: "chatcmpl-1", requestModel: "gpt-4o",
		responseModel: "gpt-4o-2024-08-06", layer: "client", at: t0})
	have.add(stored{traceID: "t1", spanID: "o1", requestModel: "text-embedding-3-small", layer: "otel", at: t0})
	c := func(span, resp, model string, d time.Duration) pipeline.LlmPendingRow {
		return pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{TraceID: "t1", SpanID: span, ResponseID: resp,
			ResponseModel: model, Timestamp: t0.Add(d), CaptureLayer: "otel"}}
	}
	for _, tc := range []struct {
		name string
		call pipeline.LlmPendingRow
		want bool
	}{
		{"same span", c("l1", "", "", time.Hour), true},
		{"same response id", c("x", "chatcmpl-1", "other", time.Hour), true},
		{"no id, same model as the SDK's within 50ms", c("x", "", "gpt-4o-2024-08-06", 30*time.Millisecond), true},
		{"no id, same model, earlier within 50ms", c("x", "", "gpt-4o", -40*time.Millisecond), true},
		{"no id, same model, 80ms apart", c("x", "", "gpt-4o", 80*time.Millisecond), false},
		{"no id, other model", c("x", "", "claude-sonnet-4-5", time.Millisecond), false},
		{"a different response id", c("x", "chatcmpl-2", "gpt-4o", time.Millisecond), false},
		// Review item 5: a parallel framework call is never taken for another framework call.
		{"otel vs otel, same model, same ms", c("x", "", "text-embedding-3-small", 0), false},
	} {
		if got := have.contains(tc.call); got != tc.want {
			t.Errorf("%s: contains = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestChunks(t *testing.T) {
	ids := make([]string, 1201)
	got := chunks(ids, 500)
	if len(got) != 3 || len(got[0]) != 500 || len(got[2]) != 201 || chunks(nil, 500) != nil {
		t.Fatalf("chunks = %d", len(got))
	}
}
