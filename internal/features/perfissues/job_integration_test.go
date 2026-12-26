//go:build integration

package perfissues_test

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/features/perfissues"
	"github.com/apilens/apilens/internal/features/perfissues/perftest"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

type fixture struct {
	ctx     context.Context
	pool    *pgxpool.Pool
	conn    driver.Conn
	seed    bootstrap.Result
	now     time.Time
	scanner *perfissues.Scanner
	inserts pipeline.Inserters
}

func newFixture(t *testing.T, opts perfissues.Options) *fixture {
	t.Helper()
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
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{ctx: ctx, pool: pool, conn: conn, seed: seed, inserts: pipeline.ClickHouseInserters(conn),
		now: time.Now().UTC().Truncate(time.Minute)}
	f.scanner = perfissues.New(pool, conn, logger, nil).WithClock(func() time.Time { return f.now }).WithOptions(opts)
	return f
}

func (f *fixture) trace(n int, at time.Time, method, path string) perftest.Trace {
	return perftest.Trace{ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: "production",
		TraceID: fmt.Sprintf("%032x", n), Start: at, Method: method, Path: path, ConsumerID: fmt.Sprintf("consumer-%d", n)}
}

func (f *fixture) insert(t *testing.T, rows ...[]pipeline.SpanRow) {
	t.Helper()
	for _, r := range rows {
		if err := f.inserts.Spans(f.ctx, r); err != nil {
			t.Fatal(err)
		}
	}
}

func (f *fixture) run(t *testing.T) perfissues.Result {
	t.Helper()
	res, err := f.scanner.Run(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

type event struct {
	Detector, Trace, Parent, Span, Method, Path, Consumer, System, Target, Subject, Fingerprint string
	Calls                                                                                       uint32
	TotalMs, MaxMs                                                                              float64
	At                                                                                          time.Time
}

func (f *fixture) events(t *testing.T) []event {
	t.Helper()
	rows, err := f.conn.Query(f.ctx, `SELECT detector, trace_id, parent_span_id, span_id, root_method, root_path, consumer_id,
		dep_system, dep_target, subject, fingerprint, calls, total_ms, max_ms, timestamp
		FROM api_perf_issue_events WHERE project_id = ? ORDER BY trace_id, detector`, f.seed.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []event
	for rows.Next() {
		var e event
		if err := rows.Scan(&e.Detector, &e.Trace, &e.Parent, &e.Span, &e.Method, &e.Path, &e.Consumer, &e.System, &e.Target,
			&e.Subject, &e.Fingerprint, &e.Calls, &e.TotalMs, &e.MaxMs, &e.At); err != nil {
			t.Fatal(err)
		}
		out = append(out, e)
	}
	return out
}

type rollup struct {
	Fingerprint, Path, Method string
	Occurrences, Consumers    uint64
}

// rollups reads the performance rows of an error rollup, per Fingerprint.
func (f *fixture) rollups(t *testing.T, table string) map[string]rollup {
	t.Helper()
	rows, err := f.conn.Query(f.ctx, `SELECT fingerprint, any(path), any(method), sum(occurrences), uniqMerge(consumers)
		FROM `+table+` WHERE project_id = ? AND source = 'performance' AND status_code = 0 GROUP BY fingerprint`, f.seed.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]rollup{}
	for rows.Next() {
		var r rollup
		if err := rows.Scan(&r.Fingerprint, &r.Path, &r.Method, &r.Occurrences, &r.Consumers); err != nil {
			t.Fatal(err)
		}
		out[r.Fingerprint] = r
	}
	return out
}

func testOptions() perfissues.Options {
	o := perfissues.DefaultOptions()
	o.PageTraces = 2 // several pages per run
	o.SpansPerTrace = 40
	return o
}

func TestScanStoresFindingsOnce(t *testing.T) {
	f := newFixture(t, testOptions())
	at := f.now.Add(-10 * time.Minute)
	nPlusOne := f.trace(1, at, "GET", "/reports/orders")
	nPlusOneAgain := f.trace(2, at.Add(time.Second), "GET", "/reports/orders")
	slow := f.trace(3, at.Add(2*time.Second), "GET", "/orders")
	repeated := f.trace(4, at.Add(3*time.Second), "POST", "/checkout")
	quiet := f.trace(5, at.Add(4*time.Second), "GET", "/quiet")
	huge := f.trace(6, at.Add(5*time.Second), "GET", "/huge")
	unsettled := f.trace(7, f.now.Add(-30*time.Second), "GET", "/reports/orders")
	f.insert(t,
		nPlusOne.Queries(12, 5), nPlusOneAgain.Queries(10, 6), slow.SlowQuery(1500), repeated.Calls(10, 20),
		// Below every threshold: nine queries, nine calls and a 900 ms query.
		quiet.Queries(9, 5), quiet.Calls(9, 20)[1:], quiet.SlowQuery(900)[1:],
		huge.Queries(45, 5), // over the span cap of the test options
		unsettled.Queries(12, 5),
	)

	res := f.run(t)
	if res.Findings != 4 || res.Traces != 5 || res.Skipped != 1 || res.Known != 0 || res.Behind != 0 {
		t.Fatalf("first run = %+v, want 4 findings in 5 scanned traces and 1 skipped", res)
	}
	events := f.events(t)
	if len(events) != 4 {
		t.Fatalf("got %d events, want 4: %+v", len(events), events)
	}
	wantFP := perfissues.Fingerprint(perfissues.DetectorNPlusOne, "GET", "/reports/orders", "postgresql", "shop", perftest.QuerySubject)
	if e := events[0]; e.Detector != perfissues.DetectorNPlusOne || e.Trace != nPlusOne.TraceID || e.Parent != perftest.RootSpanID ||
		e.Span != perftest.ChildSpanID(0) || e.Method != http.MethodGet || e.Path != "/reports/orders" || e.Consumer != "consumer-1" ||
		e.System != "postgresql" || e.Target != "shop" || e.Subject != perftest.QuerySubject || e.Calls != 12 || e.TotalMs != 60 || e.MaxMs != 5 ||
		e.Fingerprint != wantFP || !e.At.Equal(at.Add(time.Millisecond)) {
		t.Errorf("n+1 event = %+v", e)
	}
	if e := events[1]; e.Detector != perfissues.DetectorNPlusOne || e.Trace != nPlusOneAgain.TraceID || e.Fingerprint != wantFP || e.Calls != 10 {
		t.Errorf("second n+1 event = %+v", e)
	}
	if e := events[2]; e.Detector != perfissues.DetectorSlowQuery || e.Trace != slow.TraceID || e.Span != perftest.ChildSpanID(0) ||
		e.Subject != perftest.SlowQuerySubject || e.Calls != 1 || e.MaxMs != 1500 || e.Path != "/orders" {
		t.Errorf("slow query event = %+v", e)
	}
	if e := events[3]; e.Detector != perfissues.DetectorRepeatedHTTP || e.Trace != repeated.TraceID || e.Span != perftest.ChildSpanID(0) ||
		e.Subject != perftest.CallSubject || e.Target != "inventory:8080" || e.Calls != 10 || e.TotalMs != 200 || e.Method != http.MethodPost {
		t.Errorf("repeated call event = %+v", e)
	}

	wantRollups := map[string]rollup{
		wantFP:                {wantFP, "/reports/orders", "GET", 2, 2},
		events[2].Fingerprint: {events[2].Fingerprint, "/orders", "GET", 1, 1},
		events[3].Fingerprint: {events[3].Fingerprint, "/checkout", "POST", 1, 1},
	}
	check := func(when string) {
		t.Helper()
		for _, table := range []string{"api_errors_1m", "api_errors_1h"} {
			got := f.rollups(t, table)
			if len(got) != len(wantRollups) {
				t.Fatalf("%s: %s has %d performance fingerprints, want %d: %+v", when, table, len(got), len(wantRollups), got)
			}
			for fp, w := range wantRollups {
				if got[fp] != w {
					t.Errorf("%s: %s[%s] = %+v, want %+v", when, table, fp, got[fp], w)
				}
			}
		}
		if n := len(f.events(t)); n != 4 {
			t.Errorf("%s: %d events, want 4", when, n)
		}
	}
	check("after the first run")

	// The next run starts at the watermark: nothing new.
	if res := f.run(t); res.Findings != 0 || res.Traces != 0 {
		t.Errorf("second run = %+v, want nothing", res)
	}
	check("after the second run")

	// A crash after the findings were stored and before the watermark moved:
	// the same window is scanned again and every finding is already there.
	if _, err := f.pool.Exec(f.ctx, `DELETE FROM perf_issue_state WHERE project_id = $1`, f.seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	if res := f.run(t); res.Findings != 0 || res.Known != 4 || res.Traces != 5 {
		t.Errorf("replayed run = %+v, want 4 known findings and none stored", res)
	}
	check("after the replay")

	// Two minutes later the trace that had not settled is scanned.
	f.now = f.now.Add(2 * time.Minute)
	if res := f.run(t); res.Findings != 1 || res.Traces != 1 {
		t.Errorf("later run = %+v, want the one settled trace", res)
	}
	if got := f.rollups(t, "api_errors_1m")[wantFP]; got.Occurrences != 3 || got.Consumers != 3 {
		t.Errorf("rollup after the settled trace = %+v, want 3 occurrences of 3 consumers", got)
	}
}

func TestScanPageBudget(t *testing.T) {
	o := testOptions()
	o.MaxPages = 1
	f := newFixture(t, o)
	at := f.now.Add(-10 * time.Minute)
	for i := 1; i <= 5; i++ {
		// Two traces share each start time, so paging has to break the tie.
		f.insert(t, f.trace(i, at.Add(time.Duration(i/2)*time.Second), "GET", "/reports/orders").Queries(10, 6))
	}
	total := 0
	for run, want := range []struct{ findings, behind int }{{2, 1}, {2, 1}, {1, 0}, {0, 0}} {
		res := f.run(t)
		if res.Findings != want.findings || res.Behind != want.behind {
			t.Fatalf("run %d = %+v, want %d findings and behind %d", run, res, want.findings, want.behind)
		}
		total += res.Findings
	}
	if n := len(f.events(t)); n != 5 || total != 5 {
		t.Errorf("%d events from %d findings, want 5 and 5", n, total)
	}
}
