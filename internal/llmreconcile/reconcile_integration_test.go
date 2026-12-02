//go:build integration

package llmreconcile

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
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

// All tests share one ClickHouse (each uses its own projects); the
// container lives for the whole package run.
var (
	shared     env
	sharedErr  error
	sharedOnce sync.Once
)

func TestMain(m *testing.M) {
	code := m.Run()
	if shared.conn != nil {
		_ = shared.conn.Close()
	}
	if stopShared != nil {
		stopShared()
	}
	os.Exit(code)
}

var stopShared func()

func setup(t *testing.T) env {
	t.Helper()
	sharedOnce.Do(func() {
		ctx := context.Background()
		cfg, stop, err := testutil.ClickHouseShared(ctx)
		if err != nil {
			sharedErr = err
			return
		}
		stopShared = stop
		if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
			sharedErr = err
			return
		}
		conn, err := ch.Connect(ctx, cfg)
		if err != nil {
			sharedErr = err
			return
		}
		shared = env{ctx: ctx, conn: conn, ins: pipeline.ClickHouseInserters(conn)}
	})
	if sharedErr != nil {
		t.Fatal(sharedErr)
	}
	e := shared
	e.now = time.Now().UTC().Truncate(time.Millisecond)
	return e
}

// newRec is a Reconciler limited to projects (the ClickHouse is shared).
func newRec(t *testing.T, e env, clock *time.Time, projects ...uuid.UUID) *Reconciler {
	t.Helper()
	o := DefaultOptions()
	o.Projects = projects
	return New(e.conn, nil, testutil.Logger(t), nil).WithClock(func() time.Time { return *clock }).WithOptions(o)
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

func sdkCall(project uuid.UUID, trace, span, resp, model string, appID uuid.UUID, at time.Time) pipeline.LlmCallRow {
	return pipeline.LlmCallRow{ProjectID: project, AppID: appID, Environment: "production", Timestamp: at, TraceID: trace,
		SpanID: span, ResponseID: resp, Attribution: "request", Method: "POST", Path: "/ask", Provider: "openai",
		RequestModel: model, Operation: "chat", InputTokens: 100, Status: "ok", Attempt: 1, CaptureLayer: "client"}
}

func tid(prefix string, i int) string { return fmt.Sprintf("%s%0*d", prefix, 32-len(prefix), i) }

// TestReconcile (P7.3, P7.4): a span before its request waits and is then
// linked; a span after its request is linked; a span with no request goes
// in unattributed once it is past Timeout; a call another service made for
// the edge request keeps the edge as its root endpoint and gets the agent
// above it; one call seen by the SDK, an OpenInference and a LiteLLM span is
// stored once; parallel framework calls without ids all stay; an exporter's
// retry received another day is one call; each call leaves pending once.
func TestReconcile(t *testing.T) {
	e := setup(t)
	ctx, ins, now := e.ctx, e.ins, e.now
	project, app, other := uuid.New(), uuid.New(), uuid.New()
	clock := now
	rec := newRec(t, e, &clock, project)

	const (
		before = "aaaa0000000000000000000000000001"
		after  = "aaaa0000000000000000000000000002"
		never  = "aaaa0000000000000000000000000003"
		micro  = "aaaa0000000000000000000000000004"
		dup    = "aaaa0000000000000000000000000005"
		pair   = "aaaa0000000000000000000000000006"
		par    = "aaaa0000000000000000000000000007"
	)
	at := now.Add(-2 * time.Minute)
	recent := now.Add(-time.Minute)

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
		span(micro, "00000000000000e2", "00000000000000e1", nil),
		span(micro, "00000000000000e3", "00000000000000e2", nil),
		span(micro, "00000000000000e4", "00000000000000e3", map[string]string{"apilens.ai.kind": "agent", "apilens.ai.agent": "planner"}),
	}); err != nil {
		t.Fatal(err)
	}
	sdk := sdkCall(project, dup, "00000000000000d9", "chatcmpl-DUP", "gpt-4o", app, at)
	sdk.ResponseModel, sdk.ConsumerID = "gpt-4o-2024-08-06", "initech"
	if err := ins.LlmCalls(ctx, []pipeline.LlmCallRow{sdk}); err != nil {
		t.Fatal(err)
	}
	retried := call(project, after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent.Add(-25*time.Hour), 12)
	if err := ins.LlmPending(ctx, []pipeline.LlmPendingRow{
		call(project, before, "00000000000000b2", "00000000000000b1", "", "gpt-4o", app, at, recent, 11),
		call(project, after, "00000000000000a2", "00000000000000a1", "", "gpt-4o", app, at, recent, 12),
		retried, // the exporter's retry, received another day
		call(project, never, "00000000000000c2", "", "", "gpt-4o", app, now.Add(-11*time.Minute), now.Add(-11*time.Minute), 13),
		call(project, micro, "00000000000000e5", "00000000000000e4", "", "gpt-4o", app, at, recent, 14),
		call(project, dup, "00000000000000d2", "00000000000000d1", "", "gpt-4o-2024-08-06", app, at.Add(3*time.Millisecond), recent, 100),
		call(project, dup, "00000000000000d3", "00000000000000d2", "chatcmpl-DUP", "gpt-4o", app, at.Add(4*time.Millisecond), recent, 100),
		call(project, pair, "00000000000000f2", "00000000000000f1", "", "gpt-4o", app, at.Add(2*time.Millisecond), recent, 50),
		call(project, pair, "00000000000000f3", "00000000000000f2", "chatcmpl-PAIR", "gpt-4o", app, at.Add(3*time.Millisecond), recent, 50),
		call(project, par, "0000000000000072", "0000000000000071", "", "text-embedding-3-small", app, at.Add(1*time.Millisecond), recent, 5),
		call(project, par, "0000000000000073", "0000000000000071", "", "text-embedding-3-small", app, at.Add(2*time.Millisecond), recent, 6),
		call(project, par, "0000000000000074", "0000000000000071", "", "text-embedding-3-small", app, at.Add(3*time.Millisecond), recent, 7),
		call(project, after, "00000000000000a3", "00000000000000a1", "", "gpt-4o", app, at.Add(200*time.Millisecond), now.Add(-time.Second), 15),
	}); err != nil {
		t.Fatal(err)
	}

	res, err := rec.Run(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	// d2 (no id, Δ3 ms) pairs with the SDK call; d3 matches its id in the trace.
	if res.Linked != 7 || res.Unlinked != 1 || res.Duplicates != 2 || res.Waiting != 1 {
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
	if n := pendingCount(t, e, project); n != 2 {
		t.Fatalf("pending after first run = %d, want 2", n)
	}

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

	// A late retry of an export whose call already moved stays behind its mark.
	if err := ins.LlmPending(ctx, []pipeline.LlmPendingRow{retried}); err != nil {
		t.Fatal(err)
	}
	if res, err = rec.Run(ctx); err != nil || res.Linked+res.Unlinked+res.Duplicates != 0 {
		t.Fatalf("third run = %+v, %v", res, err)
	}
	checkCalls(t, "third run", readCalls(t, e, project), want)
	if n := pendingCount(t, e, project); n != 0 {
		t.Fatalf("pending = %d, want 0", n)
	}
}

// TestReconcileWaitsForTheSDKReport (round 2, item 8): a span linked to a
// request that ended moments ago waits, so the SDK's report is stored first.
func TestReconcileWaitsForTheSDKReport(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := newRec(t, e, &clock, project)
	const tr = "bbbb0000000000000000000000000001"
	at := e.now.Add(-20 * time.Second)
	if err := e.ins.Requests(e.ctx, []pipeline.RequestRow{req(project, tr, "00000000000000b1", app, "POST", "/chat", "acme", at)}); err != nil {
		t.Fatal(err)
	}
	if err := e.ins.LlmPending(e.ctx, []pipeline.LlmPendingRow{
		call(project, tr, "00000000000000b2", "00000000000000b1", "", "gpt-4o", app, at.Add(10*time.Millisecond), e.now.Add(-time.Minute), 9),
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := rec.Run(e.ctx); err != nil || res.Waiting != 1 || res.Linked != 0 {
		t.Fatalf("first run = %+v, %v; want the call held", res, err)
	}
	if err := e.ins.LlmCalls(e.ctx, []pipeline.LlmCallRow{sdkCall(project, tr, "00000000000000c9", "", "gpt-4o", app, at.Add(12*time.Millisecond))}); err != nil {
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

// TestReconcileOutageLosesNothing (round 3, item 1): a store outage that
// lasts longer than any attempt limit, first as an infrastructure error and
// then as an unclassified one, counts nothing against the calls; after it,
// every call moves.
func TestReconcileOutageLosesNothing(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := newRec(t, e, &clock, project)
	insert := rec.insert
	var outage error = &clickhouse.Exception{Code: 252, Message: "Too many parts"}
	rec.insert = func(ctx context.Context, p uuid.UUID, rows []pipeline.LlmCallRow) error {
		if outage != nil {
			return outage
		}
		return insert(ctx, p, rows)
	}
	old := e.now.Add(-11 * time.Minute)
	var rows []pipeline.LlmPendingRow
	for i := range 20 {
		rows = append(rows, call(project, tid("cccc", i), "00000000000000c1", "", "", "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	for run := range 2 * PoisonAfter * 2 {
		if run == PoisonAfter*2 {
			outage = errors.New("insert: server answered garbage") // unclassified, and every write fails
		}
		clock = e.now.Add(time.Duration(run) * time.Minute)
		res, err := rec.Run(e.ctx)
		if err != nil || res.Attempts != 0 || res.DeadLetters != 0 || res.Linked+res.Unlinked != 0 {
			t.Fatalf("run %d during the outage = %+v, %v", run, res, err)
		}
	}
	if n := maxAttempts(t, e, project); n != 0 {
		t.Fatalf("attempts = %d during an outage, want 0", n)
	}
	outage = nil
	clock = e.now.Add(time.Hour)
	if res, err := rec.Run(e.ctx); err != nil || res.Unlinked != 20 {
		t.Fatalf("after the outage = %+v, %v", res, err)
	}
	if got := readCalls(t, e, project); len(got) != 20 {
		t.Fatalf("stored = %d, want all 20", len(got))
	}
}

// TestReconcilePoisonRow (round 3, items 1 and 14): one row that cannot be
// written and one whose trace cannot be read, in pages of good rows. The good
// rows move at once; the two count one attempt per run; at the third run
// (PoisonAfter) the unreadable one moves unattributed without its trace and
// the unwritable one is kept in api_llm_calls_dead.
func TestReconcilePoisonRow(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := newRec(t, e, &clock, project)
	const badWrite, badRead = "00000000000000ff", "00000000000000fe"
	insert, load := rec.insert, rec.load
	rec.insert = func(ctx context.Context, p uuid.UUID, rows []pipeline.LlmCallRow) error {
		for _, r := range rows {
			if r.SpanID == badWrite {
				return errors.New("append row: cannot convert")
			}
		}
		return insert(ctx, p, rows)
	}
	rec.load = func(ctx context.Context, p uuid.UUID, calls []pendingRow) (map[string]*trace, error) {
		for _, c := range calls {
			if c.SpanID == badRead {
				return nil, errors.New("read spans: malformed attribute")
			}
		}
		return load(ctx, p, calls)
	}
	old := e.now.Add(-11 * time.Minute)
	good := func(run int) []pipeline.LlmPendingRow {
		var rows []pipeline.LlmPendingRow
		for i := range 10 {
			rows = append(rows, call(project, tid(fmt.Sprintf("d%d", run), i), "00000000000000d1", "", "", "gpt-4o", app, old, old, 1))
		}
		return rows
	}
	if err := e.ins.LlmPending(e.ctx, append(good(0),
		call(project, tid("dfff", 1), badWrite, "", "", "gpt-4o", app, old, old, 1),
		call(project, tid("dffe", 1), badRead, "", "", "gpt-4o", app, old, old, 1))); err != nil {
		t.Fatal(err)
	}
	for run := 1; run <= PoisonAfter; run++ {
		clock = e.now.Add(time.Duration(run) * time.Minute)
		res, err := rec.Run(e.ctx)
		if err != nil || res.Infra != nil {
			t.Fatalf("run %d: %v %v", run, err, res.Infra)
		}
		if res.Unlinked < 10 || res.Suspects != 2 {
			t.Fatalf("run %d = %+v; the good rows move, the two are isolated", run, res)
		}
		switch run {
		case 1, 2:
			if res.DeadLetters != 0 || maxAttempts(t, e, project) != uint8(run) { // #nosec G115
				t.Fatalf("run %d = %+v, attempts %d", run, res, maxAttempts(t, e, project))
			}
		case PoisonAfter:
			if res.DeadLetters != 1 || res.Unlinked != 11 {
				t.Fatalf("run %d = %+v; want the unwritable call dead-lettered, the unreadable one moved", run, res)
			}
		}
		// Steady traffic: new good rows each minute.
		if err := e.ins.LlmPending(e.ctx, good(run)); err != nil {
			t.Fatal(err)
		}
	}
	var dead uint64
	if err := e.conn.QueryRow(e.ctx, `SELECT count() FROM api_llm_calls_dead WHERE project_id = ? AND span_id = ? AND attempts = ?`,
		project, badWrite, uint8(PoisonAfter)).Scan(&dead); err != nil || dead != 1 {
		t.Fatalf("dead letters = %d, %v", dead, err)
	}
	unread := 0
	for _, c := range readCalls(t, e, project) {
		if c.SpanID == badRead {
			unread++
		}
	}
	if unread != 1 {
		t.Fatalf("unreadable call stored %d times, want once", unread)
	}
}

// TestReconcileNoDoubleStore (round 3, item 2): a call stored by a run whose
// mark write failed, and a call at its last attempt (moved without its
// trace), are both found stored by their exact keys and dropped.
func TestReconcileNoDoubleStore(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := newRec(t, e, &clock, project)
	old := e.now.Add(-11 * time.Minute)
	stored1 := call(project, tid("eeee", 1), "00000000000000e1", "", "", "gpt-4o", app, old, old, 1)
	stored2 := call(project, tid("eeee", 2), "00000000000000e2", "", "chatcmpl-Q", "gpt-4o", app, old, old, 1)
	fresh := call(project, tid("eeee", 3), "00000000000000e3", "", "", "gpt-4o", app, old, old, 1)
	// Both already in api_llm_calls (a run that inserted and then lost its marks).
	row2 := stored2.LlmCallRow
	row2.SpanID = "00000000000000f2" // an SDK row: same trace and response id, another span
	row2.CaptureLayer = "client"
	if err := e.ins.LlmCalls(e.ctx, []pipeline.LlmCallRow{stored1.LlmCallRow, row2}); err != nil {
		t.Fatal(err)
	}
	if err := e.ins.LlmPending(e.ctx, []pipeline.LlmPendingRow{stored1, stored2, fresh}); err != nil {
		t.Fatal(err)
	}
	// stored2 is at its last attempt: it goes the quarantine way.
	if err := rec.writeMarkBatch(e.ctx, []mark{{row: pendingRow{LlmPendingRow: stored2}, attempts: PoisonAfter - 1}}, 1); err != nil {
		t.Fatal(err)
	}
	load := rec.load
	rec.load = func(ctx context.Context, p uuid.UUID, calls []pendingRow) (map[string]*trace, error) {
		for _, c := range calls {
			if c.SpanID == stored2.SpanID {
				return nil, errors.New("read spans: malformed attribute")
			}
		}
		return load(ctx, p, calls)
	}
	res, err := rec.Run(e.ctx)
	if err != nil || res.Duplicates != 2 || res.Unlinked != 1 {
		t.Fatalf("run = %+v, %v", res, err)
	}
	if got := readCalls(t, e, project); len(got) != 3 {
		t.Fatalf("stored = %+v, want 3 (no call twice)", got)
	}
}

// TestReconcileFairness (round 3, items 3 and 14): with a small page and run
// budget, projects are served round-robin, so every project makes progress
// every couple of runs, and all of them finish.
func TestReconcileFairness(t *testing.T) {
	e := setup(t)
	app := uuid.New()
	clock := e.now
	opts := DefaultOptions()
	projects := []uuid.UUID{uuid.New(), uuid.New(), uuid.New()}
	opts.PageRows, opts.ProjectPages, opts.MaxPages, opts.Projects = 2, 1, 2, projects
	rec := newRec(t, e, &clock).WithOptions(opts)
	old := e.now.Add(-11 * time.Minute)
	var rows []pipeline.LlmPendingRow
	for _, p := range projects {
		for i := range 6 {
			rows = append(rows, call(p, tid("f", i), "00000000000000f1", "", "", "gpt-4o", app, old, old, 1))
		}
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	for run := range 2 {
		if _, err := rec.Run(e.ctx); err != nil {
			t.Fatal(err)
		}
		_ = run
	}
	for _, p := range projects {
		if n := len(readCalls(t, e, p)); n < 2 {
			t.Fatalf("project %s moved %d calls in two runs, want progress for every project", p, n)
		}
	}
	for range 10 {
		if _, err := rec.Run(e.ctx); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range projects {
		if n := len(readCalls(t, e, p)); n != 6 {
			t.Fatalf("project %s moved %d, want 6", p, n)
		}
	}
	// A run with no budget starts no page.
	opts.RunBudget = 0
	if res, err := rec.WithOptions(opts).Run(e.ctx); err != nil || res.Linked+res.Unlinked+res.Waiting != 0 {
		t.Fatalf("no-budget run = %+v, %v", res, err)
	}
}

// TestReconcileCursorResumes (items 3 and 14): waiting calls at the front of
// a project never hide the movable ones behind them: each run resumes after
// the last page.
func TestReconcileCursorResumes(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	opts := DefaultOptions()
	opts.PageRows, opts.ProjectPages, opts.Projects = 2, 1, []uuid.UUID{project}
	rec := newRec(t, e, &clock).WithOptions(opts)
	waiting := e.now.Add(-time.Minute)
	old := e.now.Add(-11 * time.Minute)
	var rows []pipeline.LlmPendingRow
	for i := range 3 {
		rows = append(rows, call(project, tid("a", i), "00000000000000a1", "", "", "gpt-4o", app, waiting, waiting, 1))
	}
	for i := range 2 {
		rows = append(rows, call(project, tid("b", i), "00000000000000b1", "", "", "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if _, err := rec.Run(e.ctx); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(readCalls(t, e, project)); n != 2 {
		t.Fatalf("moved = %d after 3 runs, want the 2 movable calls behind the waiting ones", n)
	}
}

// TestReconcileTruncatedReads (item 6): a trace past each per-trace cap.
// Requests cut: the call is not linked to the one request that was read;
// spans cut: the walk cannot prove the tree is complete, so the call waits;
// stored calls cut: the SDK twin past the cap is still found.
func TestReconcileTruncatedReads(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	opts := DefaultOptions()
	opts.ReqsPerTrace, opts.SpansPerTrace, opts.StoredPerKey, opts.Projects = 1, 2, 2, []uuid.UUID{project}
	rec := newRec(t, e, &clock).WithOptions(opts)
	base := e.now.Add(-30 * time.Minute)
	old := e.now.Add(-11 * time.Minute)
	reqs, spans, sdk := tid("1111", 1), tid("2222", 1), tid("3333", 1)
	long := req(project, reqs, "0000000000000a01", app, "POST", "/long", "alice", base)
	long.ResponseTimeMs = float64(time.Hour.Milliseconds())
	short := req(project, reqs, "0000000000000a02", app, "POST", "/short", "bob", base.Add(10*time.Minute))
	if err := e.ins.Requests(e.ctx, []pipeline.RequestRow{long, short}); err != nil {
		t.Fatal(err)
	}
	var sp []pipeline.SpanRow
	for i := range 5 {
		parent := ""
		if i > 0 {
			parent = fmt.Sprintf("00000000000000%02d", i-1)
		}
		sp = append(sp, pipeline.SpanRow{ProjectID: project, AppID: app, Environment: "production",
			Timestamp: base.Add(time.Duration(i) * time.Second), TraceID: spans, SpanID: fmt.Sprintf("00000000000000%02d", i),
			ParentSpanID: parent, Name: "s", Kind: "internal", Status: "ok"})
	}
	if err := e.ins.Spans(e.ctx, sp); err != nil {
		t.Fatal(err)
	}
	if err := e.ins.Requests(e.ctx, []pipeline.RequestRow{req(project, spans, "0000000000000000", app, "GET", "/tree", "carol", base)}); err != nil {
		t.Fatal(err)
	}
	var sdkRows []pipeline.LlmCallRow
	for i := range 3 {
		sdkRows = append(sdkRows, sdkCall(project, sdk, fmt.Sprintf("000000000000c0%02d", i), "", "gpt-4o", app, base.Add(time.Duration(i)*time.Second)))
	}
	if err := e.ins.LlmCalls(e.ctx, sdkRows); err != nil {
		t.Fatal(err)
	}
	if err := e.ins.LlmPending(e.ctx, []pipeline.LlmPendingRow{
		call(project, reqs, "0000000000000a10", "", "", "gpt-4o", app, base.Add(10*time.Minute+100*time.Millisecond), old, 1),
		call(project, spans, "0000000000000b10", "0000000000000004", "", "gpt-4o", app, base.Add(5*time.Second), old, 2),
		call(project, sdk, "0000000000000c10", "", "", "gpt-4o", app, base.Add(2*time.Second+10*time.Millisecond), old, 3),
	}); err != nil {
		t.Fatal(err)
	}
	res, err := rec.Run(e.ctx)
	if err != nil || res.Duplicates != 1 || res.Waiting != 1 || res.Unlinked != 1 || res.Linked != 0 {
		t.Fatalf("run = %+v, %v", res, err)
	}
	for _, c := range readCalls(t, e, project) {
		if c.SpanID == "0000000000000a10" && (c.ConsumerID != "" || c.Attribution != "none") {
			t.Fatalf("cut requests linked the call to %+v", c)
		}
	}
}

// TestReconcileAgesOut (item 3): a call close to the pending TTL moves even
// though its wait is not over, and calls pending for more than a day are
// metered.
func TestReconcileAgesOut(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := newRec(t, e, &clock, project)
	agedAt := e.now.Add(-AgeOut - time.Hour)
	if err := e.ins.LlmPending(e.ctx, []pipeline.LlmPendingRow{
		// Its span parent is still open (it would wait an hour), but it is 6 days old.
		call(project, tid("9999", 1), "0000000000000091", "00000000000000ab", "", "gpt-4o", app, agedAt, e.now.Add(-2*24*time.Hour), 1),
		call(project, tid("9999", 2), "0000000000000092", "00000000000000ab", "", "gpt-4o", app, e.now.Add(-50*time.Minute), e.now.Add(-time.Minute), 1),
	}); err != nil {
		t.Fatal(err)
	}
	res, err := rec.Run(e.ctx)
	if err != nil || res.Aged != 1 || res.Unlinked != 1 || res.Waiting != 1 || res.Stale != 1 {
		t.Fatalf("run = %+v, %v", res, err)
	}
}

// TestReconcileSingleRunner (item 3 of round 2, item 14): two runs at once
// take turns on the transaction-scoped Postgres lock; every call is stored once.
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
		rows = append(rows, call(project, tid("dddd", i), "00000000000000d1", "", "", "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	clock := e.now
	only := DefaultOptions()
	only.Projects = []uuid.UUID{project}
	a := New(e.conn, pool, testutil.Logger(t), nil).WithClock(func() time.Time { return clock }).WithOptions(only)
	b := New(e.conn, pool, testutil.Logger(t), nil).WithClock(func() time.Time { return clock }).WithOptions(only)
	entered, tried := make(chan struct{}), make(chan struct{})
	var once sync.Once
	insert := a.insert
	a.insert = func(ctx context.Context, p uuid.UUID, rows []pipeline.LlmCallRow) error {
		once.Do(func() { close(entered) })
		<-tried
		return insert(ctx, p, rows)
	}
	var ra Result
	var ea error
	done := make(chan struct{})
	go func() { ra, ea = a.Run(e.ctx); close(done) }()
	<-entered // a holds the lock and is inside its run
	rb, eb := b.Run(e.ctx)
	close(tried)
	<-done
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

// TestReconcileLargePage (round 2, item 4): a page of 5,000 calls with long
// response ids, beyond max_query_size as one IN list, moves in one run.
func TestReconcileLargePage(t *testing.T) {
	e := setup(t)
	project, app := uuid.New(), uuid.New()
	clock := e.now
	rec := newRec(t, e, &clock, project)
	old := e.now.Add(-11 * time.Minute)
	rows := make([]pipeline.LlmPendingRow, 0, 5000)
	for i := range 5000 {
		rows = append(rows, call(project, tid("eeee", i), "00000000000000e1", "", fmt.Sprintf("chatcmpl-%040d", i), "gpt-4o", app, old, old, 1))
	}
	if err := e.ins.LlmPending(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	res, err := rec.Run(e.ctx)
	if err != nil || res.Unlinked != 5000 || res.Suspects != 0 {
		t.Fatalf("run = %+v, %v", res, err)
	}
}

// TestPendingPageQueryPrunes (item 12): the page query reads by the primary
// key; the plan is logged for the report.
func TestPendingPageQueryPrunes(t *testing.T) {
	e := setup(t)
	rows, err := e.conn.Query(e.ctx, `EXPLAIN indexes = 1 `+pendingPageQuery, uuid.New().String(), "a", "a", "b",
		e.now.UnixMilli(), e.now.Add(-ReadAge).UnixMilli(), 5000)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var plan []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, line)
	}
	text := strings.Join(plan, "\n")
	t.Logf("EXPLAIN indexes = 1:\n%s", text)
	if !strings.Contains(text, "PrimaryKey") || !strings.Contains(text, "project_id") {
		t.Fatalf("the page query does not use the primary key:\n%s", text)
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

func pendingCount(t *testing.T, e env, project uuid.UUID) uint64 {
	t.Helper()
	var n uint64
	if err := e.conn.QueryRow(e.ctx, `SELECT count() FROM api_llm_calls_pending FINAL WHERE project_id = ? AND moved = 0`, project).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func maxAttempts(t *testing.T, e env, project uuid.UUID) uint8 {
	t.Helper()
	var n uint8
	if err := e.conn.QueryRow(e.ctx, `SELECT max(attempts) FROM api_llm_calls_pending FINAL WHERE project_id = ? AND moved = 0`, project).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
