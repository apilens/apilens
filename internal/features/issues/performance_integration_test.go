//go:build integration

package issues_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/perfissues"
	"github.com/apilens/apilens/internal/features/perfissues/perftest"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

type perfIssue struct {
	Title, Culprit, Source, Detector, Status string
	Regressed                                bool
	First, Last                              time.Time
}

func (f *fixture) perfIssues(t *testing.T) map[string]perfIssue {
	t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT detector, title, culprit, source, status, regressed, first_seen, last_seen FROM issues`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]perfIssue{}
	for rows.Next() {
		var p perfIssue
		if err := rows.Scan(&p.Detector, &p.Title, &p.Culprit, &p.Source, &p.Status, &p.Regressed, &p.First, &p.Last); err != nil {
			t.Fatal(err)
		}
		out[p.Detector] = p
	}
	return out
}

// TestPerformanceFindingsBecomeIssues runs the scan job and then the real
// upkeep: findings of one Fingerprint are one unresolved Issue, counted once,
// and a resolved Issue regresses when its finding recurs.
func TestPerformanceFindingsBecomeIssues(t *testing.T) {
	f := newFixture(t)
	scanner := perfissues.New(f.pool, f.conn, testutil.Logger(t), nil).WithClock(func() time.Time { return f.now })
	scanner = scanner.WithOptions(perfissues.DefaultOptions())
	trace := func(n int, at time.Time, path string) perftest.Trace {
		return perftest.Trace{ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: "production",
			TraceID: fmt.Sprintf("%032x", n), Start: at, Method: "GET", Path: path, ConsumerID: fmt.Sprintf("c%d", n)}
	}
	spans := func(rows ...[]pipeline.SpanRow) {
		t.Helper()
		for _, r := range rows {
			if err := f.inserts.Spans(f.ctx, r); err != nil {
				t.Fatal(err)
			}
		}
	}
	scanAndUpkeep := func() {
		t.Helper()
		if _, err := scanner.Run(f.ctx); err != nil {
			t.Fatal(err)
		}
		f.now = f.now.Add(3 * time.Minute) // past the upkeep's settle
		if err := f.upkeep.Run(f.ctx); err != nil {
			t.Fatal(err)
		}
	}

	first := f.now.Add(-10 * time.Minute)
	spans(trace(1, first, "/reports/orders").Queries(12, 5), trace(2, first.Add(time.Minute), "/reports/orders").Queries(10, 6),
		trace(3, first, "/orders").SlowQuery(1500), trace(4, first, "/quiet").Queries(9, 5))
	scanAndUpkeep()

	got := f.perfIssues(t)
	if len(got) != 2 {
		t.Fatalf("got %d issues, want 2: %+v", len(got), got)
	}
	n1 := got[perfissues.DetectorNPlusOne]
	if n1.Title != "N+1 query: "+perftest.QuerySubject || n1.Culprit != "GET /reports/orders" || n1.Source != "performance" ||
		n1.Status != "unresolved" || n1.Regressed {
		t.Errorf("n+1 issue = %+v", n1)
	}
	// First and last seen are the offender spans' times, not the detection time.
	if !n1.First.Equal(first.Add(time.Millisecond)) || !n1.Last.Equal(first.Add(time.Minute+time.Millisecond)) {
		t.Errorf("n+1 issue seen %s to %s, want %s to %s", n1.First, n1.Last, first.Add(time.Millisecond), first.Add(time.Minute+time.Millisecond))
	}
	if s := got[perfissues.DetectorSlowQuery]; s.Title != "Slow query: "+perftest.SlowQuerySubject || s.Culprit != "GET /orders" || s.Source != "performance" {
		t.Errorf("slow query issue = %+v", s)
	}
	var n1ID uuid.UUID
	if err := f.pool.QueryRow(f.ctx, `SELECT id FROM issues WHERE detector = $1`, perfissues.DetectorNPlusOne).Scan(&n1ID); err != nil {
		t.Fatal(err)
	}
	if c := f.envCounts(t, n1ID); c["production"] != 2 {
		t.Errorf("n+1 occurrences = %v, want 2 in production", c)
	}

	// Another upkeep, and another scan with nothing new, count nothing twice.
	scanAndUpkeep()
	if c := f.envCounts(t, n1ID); c["production"] != 2 {
		t.Errorf("n+1 occurrences after a second run = %v, want 2", c)
	}

	// Resolved, then the finding recurs in a later trace: a Regression.
	if _, err := f.pool.Exec(f.ctx, `UPDATE issues SET status = 'resolved', resolved_at = $2 WHERE id = $1`, n1ID, f.now); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(10 * time.Minute)
	spans(trace(5, f.now.Add(-5*time.Minute), "/reports/orders").Queries(11, 5))
	scanAndUpkeep()
	got = f.perfIssues(t)
	if n1 := got[perfissues.DetectorNPlusOne]; len(got) != 2 || n1.Status != "unresolved" || !n1.Regressed {
		t.Errorf("after the finding recurred: %d issues, n+1 = %+v, want unresolved and regressed", len(got), n1)
	}
	if c := f.envCounts(t, n1ID); c["production"] != 3 {
		t.Errorf("n+1 occurrences after the regression = %v, want 3", c)
	}
}
