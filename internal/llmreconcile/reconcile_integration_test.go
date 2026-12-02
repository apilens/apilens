//go:build integration

package llmreconcile_test

import (
	"context"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmreconcile"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

type stored struct {
	SpanID, ResponseID, Attribution, Method, Path, ConsumerID, RootEndpoint, AgentName string
	Input                                                                              uint64
}

// TestReconcile runs the job against ClickHouse (P7.3, P7.4): a span that
// arrives before its request waits and is then linked; a span after its
// request is linked at once; a span with no request goes in unattributed
// after 10 minutes; a call another service made for the edge request keeps
// the edge as its root endpoint and gets the agent above it; and one call
// seen by the SDK, an OpenInference span and a LiteLLM span is stored once.
// Every call leaves pending exactly once, and a second run moves nothing.
func TestReconcile(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	cfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, cfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	ins := pipeline.ClickHouseInserters(conn)
	project, app, other := uuid.New(), uuid.New(), uuid.New()
	now := time.Now().UTC().Truncate(time.Millisecond)
	clock := now
	rec := llmreconcile.New(conn, logger).WithClock(func() time.Time { return clock })

	const (
		before = "aaaa0000000000000000000000000001" // span first, request later
		after  = "aaaa0000000000000000000000000002" // request first
		never  = "aaaa0000000000000000000000000003" // no request ever
		micro  = "aaaa0000000000000000000000000004" // edge -> service B -> agent -> call
		dup    = "aaaa0000000000000000000000000005" // the SDK, OpenInference and LiteLLM see one call
		pair   = "aaaa0000000000000000000000000006" // OpenInference and LiteLLM only
	)
	req := func(trace, span string, appID uuid.UUID, method, path, consumer string, at time.Time) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: project, AppID: appID, Environment: "production", Timestamp: at, Method: method,
			Path: path, RawPath: path, StatusCode: 200, ResponseTimeMs: 900, ConsumerID: consumer, TraceID: trace, SpanID: span, Sampled: true}
	}
	call := func(trace, span, parent, respID, model string, appID uuid.UUID, at, received time.Time, in uint64) pipeline.LlmPendingRow {
		return pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{ProjectID: project, AppID: appID, Environment: "production",
			Timestamp: at, TraceID: trace, SpanID: span, ResponseID: respID, Attribution: "none", Provider: "openai",
			RequestModel: model, Operation: "chat", InputTokens: in, OutputTokens: 10, Status: "ok", Attempt: 1,
			DurationMs: 800, CaptureLayer: "otel"}, ParentSpanID: parent, ReceivedAt: received}
	}
	at := now.Add(-2 * time.Minute)
	recent := now.Add(-time.Minute) // past the grace, inside the timeout

	if err := ins.Requests(ctx, []pipeline.RequestRow{
		req(after, "00000000000000a1", app, "POST", "/chat", "acme", at),
		req(micro, "00000000000000e1", other, "GET", "/edge", "globex", at),
		req(micro, "00000000000000e3", app, "POST", "/summarize", "", at.Add(5*time.Millisecond)),
		req(dup, "00000000000000d1", app, "POST", "/ask", "initech", at),
		req(pair, "00000000000000f1", app, "POST", "/ask", "", at),
	}); err != nil {
		t.Fatal(err)
	}
	span := func(trace, id, parent string, attrs map[string]string) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: project, AppID: app, Environment: "production", Timestamp: at, TraceID: trace,
			SpanID: id, ParentSpanID: parent, Name: id, Kind: "internal", Status: "ok", Attributes: attrs}
	}
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		span(micro, "00000000000000e1", "", nil),
		span(micro, "00000000000000e2", "00000000000000e1", nil), // the edge's client call to B
		span(micro, "00000000000000e3", "00000000000000e2", nil), // B's server span
		span(micro, "00000000000000e4", "00000000000000e3", map[string]string{"apilens.ai.kind": "agent", "apilens.ai.agent": "planner"}),
	}); err != nil {
		t.Fatal(err)
	}
	// The SDK already stored the dup trace's call.
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{{ProjectID: project, AppID: app, Environment: "production", Timestamp: at,
		TraceID: dup, SpanID: "00000000000000d9", ResponseID: "chatcmpl-DUP", Attribution: "request", Method: "POST", Path: "/ask",
		ConsumerID: "initech", Provider: "openai", RequestModel: "gpt-4o", ResponseModel: "gpt-4o-2024-08-06", Operation: "chat",
		InputTokens: 100, Status: "ok", Attempt: 1, CaptureLayer: "client"}}); err != nil {
		t.Fatal(err)
	}
	if err := ins.LlmPending(ctx, []pipeline.LlmPendingRow{
		call(before, "00000000000000b2", "00000000000000b1", "", "gpt-4o", app, at, recent, 11),
		call(after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12),
		call(after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12), // a retried export
		call(never, "00000000000000c2", "", "", "gpt-4o", app, at, now.Add(-11*time.Minute), 13),
		call(micro, "00000000000000e5", "00000000000000e4", "", "gpt-4o", app, at, recent, 14),
		call(dup, "00000000000000d2", "00000000000000d1", "", "gpt-4o-2024-08-06", app, at.Add(3*time.Millisecond), recent, 100),
		call(dup, "00000000000000d3", "00000000000000d2", "chatcmpl-DUP", "gpt-4o", app, at.Add(4*time.Millisecond), recent, 100),
		call(pair, "00000000000000f2", "00000000000000f1", "", "gpt-4o", app, at.Add(2*time.Millisecond), recent, 50),
		call(pair, "00000000000000f3", "00000000000000f2", "chatcmpl-PAIR", "gpt-4o", app, at.Add(3*time.Millisecond), recent, 50),
		// Received inside the grace: not read yet.
		call(after, "00000000000000a3", "00000000000000a1", "", "gpt-4o", app, at.Add(2*time.Second), now.Add(-time.Second), 15),
	}); err != nil {
		t.Fatal(err)
	}

	res, err := rec.Run(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Linked: after, micro, pair (one of two); unlinked: never; dropped: two dup reports and the other pair report.
	if res.Linked != 3 || res.Unlinked != 1 || res.Duplicates != 3 || res.Waiting != 1 {
		t.Fatalf("first run = %+v", res)
	}
	got := readCalls(t, ctx, conn, project)
	want := map[string]stored{
		"00000000000000a2": {Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", Input: 12},
		"00000000000000c2": {Attribution: "none", Input: 13},
		"00000000000000e5": {Attribution: "request", Method: "POST", Path: "/summarize", RootEndpoint: "GET /edge", AgentName: "planner", Input: 14},
		"00000000000000d9": {ResponseID: "chatcmpl-DUP", Attribution: "request", Method: "POST", Path: "/ask", ConsumerID: "initech", Input: 100},
		"00000000000000f3": {ResponseID: "chatcmpl-PAIR", Attribution: "request", Method: "POST", Path: "/ask", Input: 50},
	}
	checkCalls(t, "first run", got, want)
	if n := pendingCount(t, ctx, conn, project); n != 2 { // before (waiting) and the one inside the grace
		t.Fatalf("pending after first run = %d, want 2", n)
	}

	// The request of the early span arrives; a minute later both are linked.
	if err := ins.Requests(ctx, []pipeline.RequestRow{req(before, "00000000000000b1", app, "GET", "/stream", "hooli", at)}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(time.Minute)
	if res, err = rec.Run(ctx); err != nil || res.Linked != 2 || res.Waiting != 0 || res.Duplicates != 0 {
		t.Fatalf("second run = %+v, %v", res, err)
	}
	want["00000000000000b2"] = stored{Attribution: "request", Method: "GET", Path: "/stream", ConsumerID: "hooli", Input: 11}
	want["00000000000000a3"] = stored{Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", Input: 15}
	checkCalls(t, "second run", readCalls(t, ctx, conn, project), want)

	// A run whose delete failed left a copy in pending: it is dropped, not stored again.
	if err := ins.LlmPending(ctx, []pipeline.LlmPendingRow{call(after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12)}); err != nil {
		t.Fatal(err)
	}
	if res, err = rec.Run(ctx); err != nil || res.Duplicates != 1 || res.Linked+res.Unlinked != 0 {
		t.Fatalf("third run = %+v, %v", res, err)
	}
	checkCalls(t, "third run", readCalls(t, ctx, conn, project), want)
	if n := pendingCount(t, ctx, conn, project); n != 0 {
		t.Fatalf("pending = %d, want 0", n)
	}
}

func readCalls(t *testing.T, ctx context.Context, conn driver.Conn, project uuid.UUID) []stored {
	t.Helper()
	rows, err := conn.Query(ctx, `SELECT span_id, response_id, attribution, method, path, consumer_id, root_endpoint, agent_name,
		input_tokens FROM api_llm_calls WHERE project_id = ? ORDER BY span_id`, project)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []stored
	for rows.Next() {
		var s stored
		if err := rows.Scan(&s.SpanID, &s.ResponseID, &s.Attribution, &s.Method, &s.Path, &s.ConsumerID, &s.RootEndpoint,
			&s.AgentName, &s.Input); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func checkCalls(t *testing.T, label string, got []stored, want map[string]stored) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: %d calls stored, want %d: %+v", label, len(got), len(want), got)
	}
	for _, g := range got {
		w, ok := want[g.SpanID]
		w.SpanID = g.SpanID
		if !ok || g != w {
			t.Errorf("%s: call %s = %+v, want %+v", label, g.SpanID, g, w)
		}
	}
}

func pendingCount(t *testing.T, ctx context.Context, conn driver.Conn, project uuid.UUID) uint64 {
	t.Helper()
	var n uint64
	if err := conn.QueryRow(ctx, `SELECT count() FROM api_llm_calls_pending WHERE project_id = ?`, project).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
