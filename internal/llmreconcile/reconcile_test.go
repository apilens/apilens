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
		RequestModel: "gpt-4o", Attribution: "none"}, ParentSpanID: parent}
}

// A microservice trace: the edge request (app 1) calls service B (app 2),
// whose request runs an agent that makes the call.
func microservices() *trace {
	edge := request{spanID: "s1", method: "GET", path: "/edge", consumerID: "acme", appID: edgeApp, at: t0}
	svc := request{spanID: "s3", method: "POST", path: "/summarize", appID: llmApp, at: t0.Add(10 * time.Millisecond)}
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
	row, ok := link(pending(llmApp, "s5", t0.Add(time.Second)), microservices())
	if !ok || row.Attribution != "request" || row.Method != "POST" || row.Path != "/summarize" || row.ConsumerID != "" ||
		row.RootEndpoint != "GET /edge" || row.AgentName != "planner" {
		t.Fatalf("row = %+v", row)
	}
	// The edge's own call: its request is the root, so no root endpoint.
	row, ok = link(pending(edgeApp, "s1", t0.Add(time.Second)), microservices())
	if !ok || row.Path != "/edge" || row.ConsumerID != "acme" || row.RootEndpoint != "" || row.AgentName != "" {
		t.Fatalf("edge row = %+v", row)
	}
}

func TestLinkFallbacks(t *testing.T) {
	tr := microservices()
	// No span tree (spans sampled out): the call's own app's request.
	tr.spans = map[string]span{}
	row, ok := link(pending(llmApp, "unknown", t0.Add(time.Second)), tr)
	if !ok || row.Path != "/summarize" || row.Attribution != "request" || row.RootEndpoint != "GET /edge" {
		t.Fatalf("same app = %+v", row)
	}
	// An app with no request in the trace: the trace's first, as propagated.
	row, ok = link(pending(uuid.New(), "", t0.Add(time.Second)), tr)
	if !ok || row.Path != "/edge" || row.Attribution != "propagated" {
		t.Fatalf("propagated = %+v", row)
	}
	// No trace at all.
	if row, ok := link(pending(llmApp, "", t0), nil); ok || row.Attribution != "none" {
		t.Fatalf("none = %+v", row)
	}
	// A cycle in the stored parents does not hang.
	tr.spans = map[string]span{"a": {parent: "b"}, "b": {parent: "a"}}
	if _, ok := tr.requestAbove("a"); ok {
		t.Fatal("cycle found a request")
	}
}

func TestStoredCallsContains(t *testing.T) {
	have := &storedCalls{keys: map[string]bool{}, responses: map[string]bool{}, byTrace: map[string][]stored{}}
	have.add(stored{traceID: "t1", spanID: "l1", responseID: "chatcmpl-1", requestModel: "gpt-4o",
		responseModel: "gpt-4o-2024-08-06", at: t0})
	c := func(span, resp, model string, d time.Duration) pipeline.LlmPendingRow {
		return pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{TraceID: "t1", SpanID: span, ResponseID: resp,
			ResponseModel: model, Timestamp: t0.Add(d)}}
	}
	for _, tc := range []struct {
		name string
		call pipeline.LlmPendingRow
		want bool
	}{
		{"same span", c("l1", "", "", time.Hour), true},
		{"same response id", c("x", "chatcmpl-1", "other", time.Hour), true},
		{"no id, same model within 50ms", c("x", "", "gpt-4o-2024-08-06", 30*time.Millisecond), true},
		{"no id, same model, earlier within 50ms", c("x", "", "gpt-4o", -40*time.Millisecond), true},
		{"no id, same model, 80ms apart", c("x", "", "gpt-4o", 80*time.Millisecond), false},
		{"no id, other model", c("x", "", "claude-sonnet-4-5", time.Millisecond), false},
		{"a different response id", c("x", "chatcmpl-2", "gpt-4o", time.Millisecond), false},
	} {
		if got := have.contains(tc.call); got != tc.want {
			t.Errorf("%s: contains = %v, want %v", tc.name, got, tc.want)
		}
	}
}
