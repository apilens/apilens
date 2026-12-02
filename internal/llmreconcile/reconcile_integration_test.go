//go:build integration

package llmreconcile

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/pg"
	"github.com/apilens/apilens/internal/testutil"
)

type storedRow struct {
	SpanID, ResponseID, Attribution, Method, Path, ConsumerID, RootEndpoint, AgentName string
	Input                                                                              uint64
}

type env struct {
	ctx  context.Context
	conn driver.Conn
	ins  pipeline.Inserters
	now  time.Time
}

// setup starts ClickHouse for one test (its container ends with the test).
func setup(t *testing.T) env {
	t.Helper()
	ctx := context.Background()
	cfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return env{ctx: ctx, conn: conn, ins: pipeline.ClickHouseInserters(conn), now: time.Now().UTC().Truncate(time.Millisecond)}
}

func req(project uuid.UUID, trace, span string, appID uuid.UUID, method, path, consumer string, at time.Time) pipeline.RequestRow {
	return pipeline.RequestRow{ProjectID: project, AppID: appID, Environment: "production", Timestamp: at, Method: method,
		Path: path, RawPath: path, StatusCode: 200, ResponseTimeMs: 900, ConsumerID: consumer, TraceID: trace, SpanID: span, Sampled: true}
}

func call(project uuid.UUID, trace, span, parent, respID, model string, appID uuid.UUID, at, received time.Time, in uint64) pipeline.LlmPendingRow {
	return pipeline.LlmPendingRow{LlmCallRow: pipeline.LlmCallRow{ProjectID: project, AppID: appID, Environment: "production",
		Timestamp: at, TraceID: trace, SpanID: span, ResponseID: respID, Attribution: "none", Provider: "openai",
		RequestModel: model, Operation: "chat", InputTokens: in, OutputTokens: 10, Status: "ok", Attempt: 1,
		DurationMs: 800, CaptureLayer: "otel"}, ParentSpanID: parent, ReceivedAt: received}
}

// TestReconcile (P7.3, P7.4): a span before its request waits and is then
// linked; a span after its request is linked; a span with no request goes
// in unattributed after 10 minutes; a call another service made for the
// edge request keeps the edge as its root endpoint and gets the agent above
// it; one call seen by the SDK, an OpenInference and a LiteLLM span is
// stored once; parallel framework calls without ids all stay; each call
// leaves pending once and a later run moves nothing.
func TestReconcile(t *testing.T) {
	e := setup(t)
	ctx, ins, now := e.ctx, e.ins, e.now
	project, app, other := uuid.New(), uuid.New(), uuid.New()
	clock := now
	rec := New(e.conn, nil, testutil.Logger(t)).WithClock(func() time.Time { return clock })

	const (
		before = "aaaa0000000000000000000000000001" // span first, request later
		after  = "aaaa0000000000000000000000000002" // request first
		never  = "aaaa0000000000000000000000000003" // no request ever
		micro  = "aaaa0000000000000000000000000004" // edge -> service B -> agent -> call
		dup    = "aaaa0000000000000000000000000005" // the SDK, OpenInference and LiteLLM see one call
		pair   = "aaaa0000000000000000000000000006" // OpenInference and LiteLLM only, no shared id
		par    = "aaaa0000000000000000000000000007" // three parallel embeddings
	)
	at := now.Add(-2 * time.Minute)
	recent := now.Add(-time.Minute) // past the grace, inside the timeout

	if err := ins.Requests(ctx, []pipeline.RequestRow{
		req(project, after, "00000000000000a1", app, "POST", "/chat", "acme", at),
		req(project, micro, "00000000000000e1", other, "GET", "/edge", "globex", at),
		req(project, micro, "00000000000000e3", app, "POST", "/summarize", "", at.Add(5*time.Millisecond)),
		req(project, dup, "00000000000000d1", app, "POST", "/ask", "initech", at),
		req(project, pair, "00000000000000f1", app, "POST", "/ask", "", at),
		req(project, par, "0000000000000071", app, "POST", "/embed", "", at),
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
		call(project, before, "00000000000000b2", "00000000000000b1", "", "gpt-4o", app, at, recent, 11),
		call(project, after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12),
		call(project, after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12), // a retried export
		call(project, never, "00000000000000c2", "", "", "gpt-4o", app, at, now.Add(-11*time.Minute), 13),
		call(project, micro, "00000000000000e5", "00000000000000e4", "", "gpt-4o", app, at, recent, 14),
		call(project, dup, "00000000000000d2", "00000000000000d1", "", "gpt-4o-2024-08-06", app, at.Add(3*time.Millisecond), recent, 100),
		call(project, dup, "00000000000000d3", "00000000000000d2", "chatcmpl-DUP", "gpt-4o", app, at.Add(4*time.Millisecond), recent, 100),
		call(project, pair, "00000000000000f2", "00000000000000f1", "", "gpt-4o", app, at.Add(2*time.Millisecond), recent, 50),
		call(project, pair, "00000000000000f3", "00000000000000f2", "chatcmpl-PAIR", "gpt-4o", app, at.Add(3*time.Millisecond), recent, 50),
		call(project, par, "0000000000000072", "0000000000000071", "", "text-embedding-3-small", app, at.Add(1*time.Millisecond), recent, 5),
		call(project, par, "0000000000000073", "0000000000000071", "", "text-embedding-3-small", app, at.Add(2*time.Millisecond), recent, 6),
		call(project, par, "0000000000000074", "0000000000000071", "", "text-embedding-3-small", app, at.Add(3*time.Millisecond), recent, 7),
		// Received inside the grace: not read yet.
		call(project, after, "00000000000000a3", "00000000000000a1", "", "gpt-4o", app, at.Add(200*time.Millisecond), now.Add(-time.Second), 15),
	}); err != nil {
		t.Fatal(err)
	}

	res, err := rec.Run(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Linked: after, micro, both pair reports (framework calls are never merged by time), 3 embeddings;
	// unlinked: never; dropped: two dup reports.
	if res.Linked != 7 || res.Unlinked != 1 || res.Duplicates != 2 || res.Waiting != 1 || res.Failed != 0 {
		t.Fatalf("first run = %+v", res)
	}
	want := map[string]storedRow{
		"00000000000000a2": {Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", Input: 12},
		"00000000000000c2": {Attribution: "none", Input: 13},
		"00000000000000e5": {Attribution: "request", Method: "POST", Path: "/summarize", RootEndpoint: "GET /edge", AgentName: "planner", Input: 14},
		"00000000000000d9": {ResponseID: "chatcmpl-DUP", Attribution: "request", Method: "POST", Path: "/ask", ConsumerID: "initech", Input: 100},
		"00000000000000f2": {Attribution: "request", Method: "POST", Path: "/ask", Input: 50},
		"00000000000000f3": {ResponseID: "chatcmpl-PAIR", Attribution: "request", Method: "POST", Path: "/ask", Input: 50},
		"0000000000000072": {Attribution: "request", Method: "POST", Path: "/embed", Input: 5},
		"0000000000000073": {Attribution: "request", Method: "POST", Path: "/embed", Input: 6},
		"0000000000000074": {Attribution: "request", Method: "POST", Path: "/embed", Input: 7},
	}
	checkCalls(t, "first run", readCalls(t, e, project), want)
	if n := pendingCount(t, e, project); n != 2 { // before (waiting) and the one inside the grace
		t.Fatalf("pending after first run = %d, want 2", n)
	}

	// The request of the early span arrives; a minute later both are linked.
	if err := ins.Requests(ctx, []pipeline.RequestRow{req(project, before, "00000000000000b1", app, "GET", "/stream", "hooli", at)}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(time.Minute)
	if res, err = rec.Run(ctx); err != nil || res.Linked != 2 || res.Waiting != 0 || res.Duplicates != 0 {
		t.Fatalf("second run = %+v, %v", res, err)
	}
	want["00000000000000b2"] = storedRow{Attribution: "request", Method: "GET", Path: "/stream", ConsumerID: "hooli", Input: 11}
	want["00000000000000a3"] = storedRow{Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", Input: 15}
	checkCalls(t, "second run", readCalls(t, e, project), want)

	// A late retry of an export whose call already moved is dropped, never stored again.
	if err := ins.LlmPending(ctx, []pipeline.LlmPendingRow{call(project, after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12)}); err != nil {
		t.Fatal(err)
	}
	if res, err = rec.Run(ctx); err != nil || res.Linked+res.Unlinked+res.Duplicates != 0 {
		t.Fatalf("third run = %+v, %v (a retry of a moved call is already marked)", res, err)
	}
	checkCalls(t, "third run", readCalls(t, e, project), want)
	if n := pendingCount(t, e, project); n != 0 {
		t.Fatalf("pending = %d, want 0", n)
	}
}

// TestReconcileWaitsForTheSDKReport (review item 8): a span linked to a
// request that ended moments ago waits, so the SDK's own report of the
// call, sent with the request, is stored first and the span is dropped.
func TestReconcileWaitsForTheSDKReport(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := New(e.conn, nil, testutil.Logger(t)).WithClock(func() time.Time { return clock })
	const trace = "bbbb0000000000000000000000000001"
	at := e.now.Add(-20 * time.Second) // the request ended about 19 s ago
	if err := e.ins.Requests(e.ctx, []pipeline.RequestRow{req(project, trace, "00000000000000b1", app, "POST", "/chat", "acme", at)}); err != nil {
		t.Fatal(err)
	}
	if err := e.ins.LlmPending(e.ctx, []pipeline.LlmPendingRow{
		call(project, trace, "00000000000000b2", "00000000000000b1", "", "gpt-4o", app, at.Add(10*time.Millisecond), e.now.Add(-time.Minute), 9),
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := rec.Run(e.ctx); err != nil || res.Waiting != 1 || res.Linked != 0 {
		t.Fatalf("first run = %+v, %v; want the call held", res, err)
	}
	// The SDK's report lands after the span (its HTTP capture of the same call).
	if err := e.ins.LlmCalls(e.ctx, []pipeline.LlmCallRow{{ProjectID: project, AppID: app, Environment: "production",
		Timestamp: at.Add(12 * time.Millisecond), TraceID: trace, SpanID: "00000000000000c9", Attribution: "request", Method: "POST",
		Path: "/chat", ConsumerID: "acme", Provider: "openai", RequestModel: "gpt-4o", Operation: "chat", InputTokens: 9,
		Status: "ok", Attempt: 1, CaptureLayer: "client"}}); err != nil {
		t.Fatal(err)
	}
	clock = e.now.Add(2 * time.Minute)
	if res, err := rec.Run(e.ctx); err != nil || res.Duplicates != 1 || res.Linked != 0 {
		t.Fatalf("second run = %+v, %v; want the span dropped as the SDK call's twin", res, err)
	}
	if got := readCalls(t, e, project); len(got) != 1 || got[0].SpanID != "00000000000000c9" {
		t.Fatalf("stored = %+v, want the SDK's row only", got)
	}
}

// TestReconcileIsolatesProjects (review item 1): one project whose trace
// reads fail and one whose writes fail never stop a healthy project; the
// first moves unattributed after QuarantineAfter failures, the second is
// dead-lettered after DeadAfter, and every run makes progress.
func TestReconcileIsolatesProjects(t *testing.T) {
	e := setup(t)
	healthy, badRead, badWrite, app := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	clock := e.now
	rec := New(e.conn, nil, testutil.Logger(t)).WithClock(func() time.Time { return clock })
	load, insert := rec.load, rec.insert
	rec.load = func(ctx context.Context, project uuid.UUID, calls []pendingRow) (map[string]*trace, *storedCalls, error) {
		if project == badRead {
			return nil, nil, errors.New("trace too big")
		}
		return load(ctx, project, calls)
	}
	rec.insert = func(ctx context.Context, project uuid.UUID, rows []pipeline.LlmCallRow) error {
		if project == badWrite {
			return errors.New("poison row")
		}
		return insert(ctx, project, rows)
	}
	old := e.now.Add(-11 * time.Minute)
	var rows []pipeline.LlmPendingRow
	for i, p := range []uuid.UUID{healthy, badRead, badWrite} {
		rows = append(rows, call(p, fmt.Sprintf("cccc00000000000000000000000000%02d", i), "00000000000000c1", "", "", "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	var total Result
	for run := range DeadAfter {
		clock = e.now.Add(time.Duration(run) * time.Minute)
		res, err := rec.Run(e.ctx)
		if err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		if run == 0 && (res.Unlinked != 1 || res.Failed != 2) {
			t.Fatalf("first run = %+v; the healthy project must move", res)
		}
		total.add(res)
	}
	if got := readCalls(t, e, healthy); len(got) != 1 || got[0].Attribution != "none" {
		t.Fatalf("healthy = %+v", got)
	}
	if got := readCalls(t, e, badRead); len(got) != 1 || got[0].Attribution != "none" {
		t.Fatalf("quarantined = %+v; want moved unattributed without reads", got)
	}
	if got := readCalls(t, e, badWrite); len(got) != 0 || total.DeadLetters != 1 {
		t.Fatalf("dead letter = %+v, total %+v", got, total)
	}
	for _, p := range []uuid.UUID{healthy, badRead, badWrite} {
		if n := pendingCount(t, e, p); n != 0 {
			t.Fatalf("project %s still has %d pending", p, n)
		}
	}
}

// TestReconcileSingleRunner (review item 3): two runs at once take turns on
// the Postgres lock; every call is stored once.
func TestReconcileSingleRunner(t *testing.T) {
	e := setup(t)
	pool, err := pg.Connect(e.ctx, testutil.Postgres(t), "test")
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	project, app := uuid.New(), uuid.New()
	old := e.now.Add(-11 * time.Minute)
	var rows []pipeline.LlmPendingRow
	for i := range 200 {
		rows = append(rows, call(project, fmt.Sprintf("dddd0000000000000000000000%06d", i), "00000000000000d1", "", "", "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	a := New(e.conn, pool, testutil.Logger(t)).WithClock(func() time.Time { return e.now })
	b := New(e.conn, pool, testutil.Logger(t)).WithClock(func() time.Time { return e.now })
	// Hold a's insert until b has tried to run.
	tried := make(chan struct{})
	insert := a.insert
	a.insert = func(ctx context.Context, p uuid.UUID, rows []pipeline.LlmCallRow) error {
		<-tried
		return insert(ctx, p, rows)
	}
	var wg sync.WaitGroup
	var ra, rb Result
	var ea, eb error
	wg.Add(1)
	go func() { defer wg.Done(); ra, ea = a.Run(e.ctx) }()
	time.Sleep(500 * time.Millisecond) // a holds the lock
	rb, eb = b.Run(e.ctx)
	close(tried)
	wg.Wait()
	if ea != nil || eb != nil || !rb.Skipped || ra.Unlinked != 200 {
		t.Fatalf("a = %+v (%v), b = %+v (%v)", ra, ea, rb, eb)
	}
	if got := readCalls(t, e, project); len(got) != 200 {
		t.Fatalf("stored = %d, want 200", len(got))
	}
	if res, err := b.Run(e.ctx); err != nil || res.Skipped || res.Unlinked+res.Linked != 0 {
		t.Fatalf("later run = %+v, %v", res, err)
	}
}

// TestReconcileLargePage (review item 4): a page of 5,000 calls with long
// response ids, beyond max_query_size as one IN list, moves in one run.
func TestReconcileLargePage(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	rec := New(e.conn, nil, testutil.Logger(t)).WithClock(func() time.Time { return e.now })
	old := e.now.Add(-11 * time.Minute)
	rows := make([]pipeline.LlmPendingRow, 0, PageRows)
	for i := range PageRows {
		rows = append(rows, call(project, fmt.Sprintf("eeee0000000000000000000000%06d", i), "00000000000000e1", "",
			fmt.Sprintf("chatcmpl-%040d", i), "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	res, err := rec.Run(e.ctx)
	if err != nil || res.Unlinked != PageRows || res.Failed != 0 {
		t.Fatalf("run = %+v, %v", res, err)
	}
	var n uint64
	if err := e.conn.QueryRow(e.ctx, `SELECT count() FROM api_llm_calls WHERE project_id = ?`, project).Scan(&n); err != nil || n != PageRows {
		t.Fatalf("stored = %d, %v", n, err)
	}
}

func readCalls(t *testing.T, e env, project uuid.UUID) []storedRow {
	t.Helper()
	rows, err := e.conn.Query(e.ctx, `SELECT span_id, response_id, attribution, method, path, consumer_id, root_endpoint, agent_name,
		input_tokens FROM api_llm_calls WHERE project_id = ? ORDER BY span_id`, project)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []storedRow
	for rows.Next() {
		var s storedRow
		if err := rows.Scan(&s.SpanID, &s.ResponseID, &s.Attribution, &s.Method, &s.Path, &s.ConsumerID, &s.RootEndpoint,
			&s.AgentName, &s.Input); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func checkCalls(t *testing.T, label string, got []storedRow, want map[string]storedRow) {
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

// pendingCount is the project's calls still pending (not yet marked moved).
func pendingCount(t *testing.T, e env, project uuid.UUID) uint64 {
	t.Helper()
	var n uint64
	if err := e.conn.QueryRow(e.ctx, `SELECT count() FROM api_llm_calls_pending FINAL WHERE project_id = ? AND moved = 0`, project).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
