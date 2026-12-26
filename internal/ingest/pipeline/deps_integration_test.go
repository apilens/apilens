//go:build integration

package pipeline_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

// A request's dependency summary lands on its row and rolls up per endpoint
// and dependency, for a sampled-out request exactly as for a sampled one; the
// spans that were kept fold into one api_traces row per trace (ADR 0012).
func TestDependencySummaryRollupsAndTraceIndex(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	sink := pipeline.NewDirectSink(config.SinkConfig{
		Ack: "flush", BatchSize: 1000, FlushInterval: 50 * time.Millisecond, QueueSize: 64,
		InsertTimeout: 10 * time.Second, RetryWindow: time.Second,
	}, pipeline.ClickHouseInserters(conn), logger, pipeline.NewMetrics(nil))
	runCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { _ = sink.Run(runCtx); close(done) }()
	defer func() { stop(); <-done }()

	project, app := uuid.New(), uuid.New()
	hour := time.Now().UTC().Truncate(time.Hour)
	const sampledTrace, droppedTrace = "4bf92f3577b34da6a3ce929d0e0e4736", "aaaa2f3577b34da6a3ce929d0e0e4736"
	request := func(at time.Time, traceID string, sampled bool, deps ...pipeline.Dependency) pipeline.RequestRow {
		return pipeline.RequestRow{ProjectID: project, AppID: app, Environment: "production", Timestamp: at,
			Method: "GET", Path: "/orders/{id}", StatusCode: 200, ResponseTimeMs: 120, TraceID: traceID,
			SpanID: "00f067aa0ba902b7", ConsumerID: "acme", Sampled: sampled, Deps: deps}
	}
	pg := func(calls uint32, total, top float64, errs uint32) pipeline.Dependency {
		return pipeline.Dependency{Kind: "db", System: "postgresql", Target: "shop", Operation: "SELECT", Calls: calls, TotalMs: total, MaxMs: top, Errors: errs}
	}
	stripe := pipeline.Dependency{Kind: "http", System: "http", Target: "api.stripe.com", Operation: "POST", Calls: 1, TotalMs: 80, MaxMs: 80}
	if err := sink.SubmitRequests(ctx, []pipeline.RequestRow{
		request(hour.Add(time.Minute), sampledTrace, true, pg(3, 30, 20, 0), stripe),
		request(hour.Add(2*time.Minute), droppedTrace, false, pg(5, 70, 40, 1)), // detail sampled out: still counted
		request(hour.Add(3*time.Minute), "", true),                              // no dependencies: in no group
	}); err != nil {
		t.Fatal(err)
	}

	// The summary is on the request row, arrays of one length.
	var groups, kinds uint64
	if err := conn.QueryRow(ctx, `SELECT sum(length(dep_calls)), sum(length(dep_kinds)) FROM api_requests WHERE project_id = ?`, project).
		Scan(&groups, &kinds); err != nil {
		t.Fatal(err)
	}
	if groups != 3 || kinds != 3 {
		t.Fatalf("stored groups = %d, kinds = %d, want 3", groups, kinds)
	}

	type dep struct {
		Requests, Calls, Errors uint64
		TotalMs, MaxMs, P95     float64
	}
	for _, table := range []string{"api_deps_1m", "api_deps_1h"} {
		rows, err := conn.Query(ctx, `
			SELECT kind, system, target, operation, sum(requests), sum(calls), sum(errors), sum(total_ms), max(max_ms),
			       toFloat64(quantilesTDigestMerge(0.5, 0.95, 0.99)(request_ms)[2])
			FROM `+table+` WHERE project_id = ? AND method = 'GET' AND path = '/orders/{id}'
			GROUP BY kind, system, target, operation`, project)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]dep{}
		for rows.Next() {
			var kind, system, target, op string
			var d dep
			if err := rows.Scan(&kind, &system, &target, &op, &d.Requests, &d.Calls, &d.Errors, &d.TotalMs, &d.MaxMs, &d.P95); err != nil {
				t.Fatal(err)
			}
			got[kind+" "+system+" "+target+" "+op] = d
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if len(got) != 2 {
			t.Fatalf("%s: groups = %+v", table, got)
		}
		db := got["db postgresql shop SELECT"]
		if db.Requests != 2 || db.Calls != 8 || db.Errors != 1 || db.TotalMs != 100 || db.MaxMs != 40 || db.P95 < 30 || db.P95 > 70 {
			t.Errorf("%s: db = %+v", table, db)
		}
		http := got["http http api.stripe.com POST"]
		if http.Requests != 1 || http.Calls != 1 || http.TotalMs != 80 || http.MaxMs != 80 {
			t.Errorf("%s: http = %+v", table, http)
		}
	}

	// Only the sampled request's spans were kept; they make one trace.
	span := func(at time.Time, id, parent, name, kind string, ms float64) pipeline.SpanRow {
		return pipeline.SpanRow{ProjectID: project, AppID: app, Environment: "production", Timestamp: at,
			TraceID: sampledTrace, SpanID: id, ParentSpanID: parent, Name: name, Kind: kind, ServiceName: "orders",
			DurationMs: ms, Status: "ok", RootMethod: "GET", RootPath: "/orders/{id}", ConsumerID: "acme", Attribution: "request"}
	}
	start := hour.Add(time.Minute)
	root := span(start, "00f067aa0ba902b7", "", "GET /orders/{id}", "server", 120)
	root.StatusCode = 200
	query := span(start.Add(5*time.Millisecond), "1111111111111111", "00f067aa0ba902b7", "SELECT ...", "db", 20)
	query.DepKind, query.DepSystem, query.DepTarget, query.DepOperation = "db", "postgresql", "shop", "SELECT"
	query2 := span(start.Add(30*time.Millisecond), "2222222222222222", "00f067aa0ba902b7", "SELECT ...", "db", 10)
	query2.DepKind, query2.DepSystem, query2.DepTarget, query2.DepOperation = "db", "postgresql", "shop", "SELECT"
	query2.Status = "error"
	charge := span(start.Add(40*time.Millisecond), "3333333333333333", "00f067aa0ba902b7", "POST https://api.stripe.com/v1/charges", "http", 80)
	charge.DepKind, charge.DepSystem, charge.DepTarget, charge.DepOperation = "http", "http", "api.stripe.com", "POST"
	// Two batches, as an SDK flushes them: the index merges them into one trace.
	if err := sink.SubmitSpans(ctx, []pipeline.SpanRow{query, query2}); err != nil {
		t.Fatal(err)
	}
	if err := sink.SubmitSpans(ctx, []pipeline.SpanRow{root, charge}); err != nil {
		t.Fatal(err)
	}

	var (
		traces, spans, errs, dbCalls, httpCalls uint64
		hasRoot, rootErr                        uint8
		rootName, method, path, consumer        string
		rootMs, dbMs, httpMs, lengthMs          float64
		services                                []string
	)
	if err := conn.QueryRow(ctx, `
		SELECT uniqExact(trace_id), sum(spans), sum(errors), max(has_root), max(root_error), max(root_name), max(root_method),
		       max(root_path), max(consumer_id), max(root_duration_ms), sum(db_calls), sum(db_ms), sum(http_calls), sum(http_ms),
		       toFloat64(dateDiff('millisecond', min(started_at), max(ended_at))), groupUniqArrayArray(services)
		FROM api_traces WHERE project_id = ? AND bucket = ?`, project, hour).
		Scan(&traces, &spans, &errs, &hasRoot, &rootErr, &rootName, &method, &path, &consumer, &rootMs, &dbCalls, &dbMs,
			&httpCalls, &httpMs, &lengthMs, &services); err != nil {
		t.Fatal(err)
	}
	if traces != 1 || spans != 4 || errs != 1 || hasRoot != 1 || rootErr != 0 || rootName != "GET /orders/{id}" ||
		method != "GET" || path != "/orders/{id}" || consumer != "acme" || rootMs != 120 {
		t.Fatalf("trace = %d traces, %d spans, %d errors, root %d/%d %q, %s %s by %q, %v ms",
			traces, spans, errs, hasRoot, rootErr, rootName, method, path, consumer, rootMs)
	}
	if dbCalls != 2 || dbMs != 30 || httpCalls != 1 || httpMs != 80 || lengthMs != 120 || len(services) != 1 || services[0] != "orders" {
		t.Fatalf("trace deps = db %d/%v http %d/%v, length %v ms, services %v", dbCalls, dbMs, httpCalls, httpMs, lengthMs, services)
	}

	// The span columns round-trip.
	var depSpans uint64
	if err := conn.QueryRow(ctx, `SELECT count() FROM api_spans WHERE project_id = ? AND trace_id = ? AND dep_kind = 'db'
		AND dep_system = 'postgresql' AND dep_target = 'shop' AND dep_operation = 'SELECT' AND root_path = '/orders/{id}'
		AND attribution = 'request' AND consumer_id = 'acme'`, project, sampledTrace).Scan(&depSpans); err != nil {
		t.Fatal(err)
	}
	if depSpans != 2 {
		t.Fatalf("db spans = %d, want 2", depSpans)
	}
}
