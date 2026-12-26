//go:build integration

package spanattr

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

type attrRow struct {
	Attribution, RootMethod, RootPath, ConsumerID, ConsumerGroup string
}

func spanAttributions(t *testing.T, e env, project uuid.UUID) map[string]attrRow {
	t.Helper()
	rows, err := e.conn.Query(e.ctx, `SELECT span_id, toString(attribution), toString(root_method), root_path, consumer_id,
		toString(consumer_group) FROM api_span_attribution FINAL WHERE project_id = ?`, project)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]attrRow{}
	for rows.Next() {
		var id string
		var a attrRow
		if err := rows.Scan(&id, &a.Attribution, &a.RootMethod, &a.RootPath, &a.ConsumerID, &a.ConsumerGroup); err != nil {
			t.Fatal(err)
		}
		if _, dup := out[id]; dup {
			t.Fatalf("span %s has two rows under FINAL", id)
		}
		out[id] = a
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

type traceRow struct{ Attribution, RootMethod, RootPath, ConsumerID string }

func traceIndex(t *testing.T, e env, project uuid.UUID, trace string) traceRow {
	t.Helper()
	var r traceRow
	if err := e.conn.QueryRow(e.ctx, `SELECT max(attribution), max(root_method), max(root_path), max(consumer_id)
		FROM api_traces WHERE project_id = ? AND trace_id = ?`, project, trace).Scan(&r.Attribution, &r.RootMethod,
		&r.RootPath, &r.ConsumerID); err != nil {
		t.Fatal(err)
	}
	return r
}

type estimateRow struct {
	Method, Path         string
	Kinds, Systems, Ops  []string
	Calls, Errors        []uint32
	TotalMs, MaxMs       []float64
	Estimated, Truncated uint8
	Spans                uint32
	Version              uint64
}

// estimates are the stored summaries of a project, by request span id.
func estimates(t *testing.T, e env, project uuid.UUID) map[string]estimateRow {
	t.Helper()
	rows, err := e.conn.Query(e.ctx, `SELECT span_id, toString(method), path, dep_kinds, dep_systems, dep_operations, dep_calls,
		dep_errors, dep_total_ms, dep_max_ms, estimated, truncated, spans, version
		FROM api_request_deps_estimated FINAL WHERE project_id = ?`, project)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]estimateRow{}
	for rows.Next() {
		var id string
		var r estimateRow
		if err := rows.Scan(&id, &r.Method, &r.Path, &r.Kinds, &r.Systems, &r.Ops, &r.Calls, &r.Errors, &r.TotalMs,
			&r.MaxMs, &r.Estimated, &r.Truncated, &r.Spans, &r.Version); err != nil {
			t.Fatal(err)
		}
		if _, dup := out[id]; dup {
			t.Fatalf("request %s has two summaries under FINAL", id)
		}
		out[id] = r
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestAttributeSpans (P8.1 to P8.3): spans that arrive without attribution
// are queued; the job links those under a stored request through the span
// tree and settles the rest as 'none' after Timeout, by newer row versions;
// the trace index gets the endpoint and consumer; a request without an SDK
// summary gets an estimated one from its spans, rewritten when more arrive;
// a request with an SDK summary never does; SDK and job spans are left alone.
func TestAttributeSpans(t *testing.T) {
	e := setup(t)
	ctx, ins := e.ctx, e.ins
	project, app, other := uuid.New(), uuid.New(), uuid.New()
	clock := time.Now().UTC()
	rec := newRec(t, e, &clock, project)

	const (
		otlp   = "bbbb0000000000000000000000000001" // an OpenTelemetry-only request
		sdk    = "bbbb0000000000000000000000000002" // an SDK request with its own summary
		orphan = "bbbb0000000000000000000000000003" // spans with no request
		native = "bbbb0000000000000000000000000004" // spans the SDK stamped
		job    = "bbbb0000000000000000000000000005" // a background job
		hop    = "bbbb0000000000000000000000000006" // two services
	)
	at := clock.Add(-2 * time.Minute).Truncate(time.Millisecond)

	server := req(project, otlp, "00000000000000a1", app, "GET", "/orders/{id}", "acme", at)
	server.ConsumerGroup = "gold"
	withDeps := req(project, sdk, "00000000000000b1", app, "POST", "/pay", "globex", at)
	withDeps.Deps = []pipeline.Dependency{{Kind: "db", System: "postgresql", Target: "shop", Operation: "INSERT", Calls: 9, TotalMs: 90, MaxMs: 20}}
	if err := ins.Requests(ctx, []pipeline.RequestRow{
		server, withDeps,
		req(project, hop, "00000000000000e1", other, "GET", "/edge", "initech", at),
		req(project, hop, "00000000000000e3", app, "POST", "/inner", "", at.Add(10*time.Millisecond)),
	}); err != nil {
		t.Fatal(err)
	}
	sp := func(trace, id, parent string, a uuid.UUID, offset time.Duration) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: project, AppID: a, Environment: "production", Timestamp: at.Add(offset), TraceID: trace,
			SpanID: id, ParentSpanID: parent, Name: id, Kind: "internal", Status: "ok", DurationMs: 1}
	}
	dep := func(row pipeline.SpanRow, kind, system, target, op string, ms float64, failed bool) pipeline.SpanRow {
		row.Kind, row.DepKind, row.DepSystem, row.DepTarget, row.DepOperation, row.DurationMs = "client", kind, system, target, op, ms
		if failed {
			row.Status = "error"
		}
		return row
	}
	stamped := sp(native, "00000000000000d2", "00000000000000d1", app, 0)
	stamped.Attribution, stamped.RootMethod, stamped.RootPath, stamped.ConsumerID = "request", "GET", "/native", "umbrella"
	jobRoot := sp(job, "00000000000000f1", "", app, 0)
	jobRoot.Attribution, jobRoot.RootPath, jobRoot.Kind = "job", "nightly_digest", "job"
	jobChild := dep(sp(job, "00000000000000f2", "00000000000000f1", app, time.Millisecond), "db", "postgresql", "shop", "SELECT", 4, false)
	jobChild.Attribution, jobChild.RootPath = "job", "nightly_digest"
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		sp(otlp, "00000000000000a1", "", app, 0),
		dep(sp(otlp, "00000000000000a2", "00000000000000a1", app, time.Millisecond), "db", "postgresql", "shop", "SELECT", 5, false),
		dep(sp(otlp, "00000000000000a3", "00000000000000a1", app, 2*time.Millisecond), "db", "postgresql", "shop", "SELECT", 7, true),
		sp(otlp, "00000000000000a4", "00000000000000a1", app, 3*time.Millisecond),
		dep(sp(otlp, "00000000000000a5", "00000000000000a4", app, 4*time.Millisecond), "http", "http", "api.stripe.com", "POST", 40, false),
		// A child whose parent was never stored: only the time fallback can link it.
		sp(otlp, "00000000000000a9", "00000000000000ff", app, 5*time.Millisecond),

		dep(sp(sdk, "00000000000000b2", "00000000000000b1", app, time.Millisecond), "db", "postgresql", "shop", "INSERT", 3, false),

		sp(orphan, "00000000000000c1", "", app, 0),
		dep(sp(orphan, "00000000000000c2", "00000000000000c1", app, time.Millisecond), "db", "postgresql", "shop", "SELECT", 2, false),

		stamped, jobRoot, jobChild,

		sp(hop, "00000000000000e1", "", other, 0),
		dep(sp(hop, "00000000000000e2", "00000000000000e1", other, time.Millisecond), "http", "http", "inner.svc", "POST", 30, false),
		sp(hop, "00000000000000e3", "00000000000000e2", app, 10*time.Millisecond),
		dep(sp(hop, "00000000000000e4", "00000000000000e3", app, 11*time.Millisecond), "db", "postgresql", "shop", "UPDATE", 6, false),
	}); err != nil {
		t.Fatal(err)
	}

	// Only the spans without attribution are queued.
	queued := spanAttributions(t, e, project)
	if len(queued) != 13 {
		t.Fatalf("queued spans = %d, want 13 (SDK and job spans are not queued): %v", len(queued), queued)
	}
	for id, a := range queued {
		if a != (attrRow{}) {
			t.Errorf("queued span %s = %+v, want empty", id, a)
		}
	}
	for _, id := range []string{"00000000000000d2", "00000000000000f1", "00000000000000f2"} {
		if _, ok := queued[id]; ok {
			t.Errorf("span %s carries its own attribution and must not be queued", id)
		}
	}

	// Inside Grace nothing is decided: the batch's requests may not be in yet.
	res, err := rec.AttributeSpans(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	if res.Linked+res.Unlinked+res.Summaries != 0 {
		t.Fatalf("inside Grace: %+v, want nothing decided", res)
	}

	clock = time.Now().UTC().Add(Grace + 5*time.Second)
	res, err = rec.AttributeSpans(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	// otlp: a1..a5; sdk: b2; hop: e1..e4. Waiting: a9 and the two orphans.
	if res.Linked != 10 || res.Unlinked != 0 || res.Waiting != 3 || res.Summaries != 3 {
		t.Fatalf("first run = %+v, want 10 linked, 3 waiting, 3 summaries", res)
	}
	got := spanAttributions(t, e, project)
	orders := attrRow{"request", "GET", "/orders/{id}", "acme", "gold"}
	for _, id := range []string{"00000000000000a1", "00000000000000a2", "00000000000000a3", "00000000000000a4", "00000000000000a5"} {
		if got[id] != orders {
			t.Errorf("span %s = %+v, want %+v", id, got[id], orders)
		}
	}
	if want := (attrRow{"request", "POST", "/pay", "globex", ""}); got["00000000000000b2"] != want {
		t.Errorf("span under the SDK request = %+v, want %+v", got["00000000000000b2"], want)
	}
	// Each span belongs to the nearest request above it.
	if want := (attrRow{"request", "GET", "/edge", "initech", ""}); got["00000000000000e1"] != want || got["00000000000000e2"] != want {
		t.Errorf("edge spans = %+v, %+v, want %+v", got["00000000000000e1"], got["00000000000000e2"], want)
	}
	if want := (attrRow{"request", "POST", "/inner", "", ""}); got["00000000000000e3"] != want || got["00000000000000e4"] != want {
		t.Errorf("inner spans = %+v, %+v, want %+v", got["00000000000000e3"], got["00000000000000e4"], want)
	}
	for _, id := range []string{"00000000000000a9", "00000000000000c1", "00000000000000c2"} {
		if got[id] != (attrRow{}) {
			t.Errorf("span %s = %+v, want still queued", id, got[id])
		}
	}

	// The trace index has the endpoint and consumer now.
	if tr := traceIndex(t, e, project, otlp); tr != (traceRow{"request", "GET", "/orders/{id}", "acme"}) {
		t.Errorf("api_traces of the OTLP trace = %+v", tr)
	}
	if tr := traceIndex(t, e, project, native); tr != (traceRow{"request", "GET", "/native", "umbrella"}) {
		t.Errorf("api_traces of the SDK trace = %+v", tr)
	}
	if tr := traceIndex(t, e, project, job); tr != (traceRow{"job", "", "nightly_digest", ""}) {
		t.Errorf("api_traces of the job trace = %+v", tr)
	}
	if tr := traceIndex(t, e, project, orphan); tr != (traceRow{}) {
		t.Errorf("api_traces of the trace with no request = %+v, want no attribution", tr)
	}

	// Estimated summaries: only for requests without an SDK summary.
	est := estimates(t, e, project)
	if len(est) != 3 {
		t.Fatalf("estimated summaries = %d, want 3 (never the SDK request): %+v", len(est), est)
	}
	if _, ok := est["00000000000000b1"]; ok {
		t.Error("a request with an SDK summary got an estimated one")
	}
	o := est["00000000000000a1"]
	if o.Method != http.MethodGet || o.Path != "/orders/{id}" || o.Estimated != 1 || o.Truncated != 0 || o.Spans != 3 ||
		!slices.Equal(o.Kinds, []string{"http", "db"}) || !slices.Equal(o.Ops, []string{"POST", "SELECT"}) ||
		!slices.Equal(o.Calls, []uint32{1, 2}) || !slices.Equal(o.Errors, []uint32{0, 1}) ||
		!slices.Equal(o.TotalMs, []float64{40, 12}) || !slices.Equal(o.MaxMs, []float64{40, 7}) {
		t.Errorf("summary of GET /orders/{id} = %+v", o)
	}
	if in := est["00000000000000e3"]; !slices.Equal(in.Ops, []string{"UPDATE"}) || !slices.Equal(in.Calls, []uint32{1}) {
		t.Errorf("summary of POST /inner = %+v, want its own query only", in)
	}
	if edge := est["00000000000000e1"]; !slices.Equal(edge.Kinds, []string{"http"}) || !slices.Equal(edge.TotalMs, []float64{30}) {
		t.Errorf("summary of GET /edge = %+v, want its outbound call only", edge)
	}
	// The SDK request's exact summary is untouched.
	var sdkCalls []uint32
	if err := e.conn.QueryRow(ctx, `SELECT dep_calls FROM api_requests WHERE project_id = ? AND trace_id = ?`, project, sdk).Scan(&sdkCalls); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(sdkCalls, []uint32{9}) {
		t.Errorf("SDK summary = %v, want [9]", sdkCalls)
	}
	// Estimates never reach the exact rollups.
	var rolled uint64
	if err := e.conn.QueryRow(ctx, `SELECT sum(calls) FROM api_deps_1m WHERE project_id = ?`, project).Scan(&rolled); err != nil {
		t.Fatal(err)
	}
	if rolled != 9 {
		t.Errorf("api_deps_1m calls = %d, want the SDK's 9 only", rolled)
	}

	// A second run finds nothing new and writes nothing.
	res, err = rec.AttributeSpans(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	if res.Linked != 0 || res.Unlinked != 0 || res.Summaries != 0 || res.Waiting != 3 {
		t.Fatalf("second run = %+v, want nothing settled", res)
	}

	// A dependency span of the same request arrives later: the summary is
	// written again, whole, as a newer version of the same row.
	if err := ins.Spans(ctx, []pipeline.SpanRow{
		dep(sp(otlp, "00000000000000a6", "00000000000000a4", app, 6*time.Millisecond), "db", "postgresql", "shop", "SELECT", 9, false),
	}); err != nil {
		t.Fatal(err)
	}
	clock = time.Now().UTC().Add(2*Grace + 10*time.Second)
	res, err = rec.AttributeSpans(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	if res.Linked != 1 || res.Summaries != 1 {
		t.Fatalf("late span run = %+v, want 1 linked and 1 summary rewritten", res)
	}
	est = estimates(t, e, project)
	again := est["00000000000000a1"]
	if len(est) != 3 || again.Version <= o.Version || again.Spans != 4 || !slices.Equal(again.Calls, []uint32{1, 3}) ||
		!slices.Equal(again.TotalMs, []float64{40, 21}) || !slices.Equal(again.MaxMs, []float64{40, 9}) {
		t.Errorf("rewritten summary = %+v (was version %d)", again, o.Version)
	}

	// After Timeout the rest is settled: the child of a lost parent goes to
	// the request of its app that was running; spans with no request are 'none'.
	clock = time.Now().UTC().Add(Timeout + time.Minute)
	res, err = rec.AttributeSpans(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	if res.Linked != 1 || res.Unlinked != 2 || res.Waiting != 0 {
		t.Fatalf("timeout run = %+v, want 1 linked, 2 unlinked", res)
	}
	got = spanAttributions(t, e, project)
	if got["00000000000000a9"] != orders {
		t.Errorf("child of a lost parent = %+v, want %+v", got["00000000000000a9"], orders)
	}
	none := attrRow{Attribution: "none"}
	if got["00000000000000c1"] != none || got["00000000000000c2"] != none {
		t.Errorf("spans with no request = %+v, %+v, want none", got["00000000000000c1"], got["00000000000000c2"])
	}
	if tr := traceIndex(t, e, project, orphan); tr != (traceRow{}) {
		t.Errorf("api_traces of the trace with no request = %+v, want no attribution", tr)
	}
	if len(estimates(t, e, project)) != 3 {
		t.Error("a trace with no request got a summary")
	}

	// Nothing is left to do, and no stored span was rewritten.
	res, err = rec.AttributeSpans(ctx)
	if err != nil || res.Infra != nil {
		t.Fatal(err, res.Infra)
	}
	if res != (SpanResult{}) {
		t.Fatalf("final run = %+v, want nothing", res)
	}
	var spans, attributed uint64
	if err := e.conn.QueryRow(ctx, `SELECT count(), countIf(attribution != '') FROM api_spans WHERE project_id = ?`, project).Scan(&spans, &attributed); err != nil {
		t.Fatal(err)
	}
	if spans != 17 || attributed != 3 {
		t.Errorf("api_spans = %d rows, %d attributed; want 17 and the 3 that arrived attributed", spans, attributed)
	}
}
