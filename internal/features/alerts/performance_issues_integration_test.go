//go:build integration

package alerts

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/features/perfissues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

// perfFindings records count performance findings of one Fingerprint at a
// minute, as the scan job stores them.
func (e *detectorEnv) perfFindings(at time.Time, count int) {
	e.t.Helper()
	ctx := context.Background()
	fp := perfissues.Fingerprint(perfissues.DetectorNPlusOne, "GET", "/orders/{id}", "postgresql", "shop", "SELECT * FROM users WHERE id = ?")
	batch, err := e.conn.PrepareBatch(ctx, `INSERT INTO api_perf_issue_events
		(project_id, app_id, environment, timestamp, detected_at, detector, fingerprint_version, fingerprint, trace_id,
		 parent_span_id, span_id, root_method, root_path, consumer_id, calls, total_ms, max_ms, dep_system, dep_target, subject)`)
	if err != nil {
		e.t.Fatal(err)
	}
	for i := 0; i < count; i++ {
		ts := at.Add(time.Duration(i%50) * time.Second)
		if err := batch.Append(e.seed.ProjectID, e.seed.AppID, "production", ts, ts, perfissues.DetectorNPlusOne, uint8(fingerprint.Version), fp,
			fmt.Sprintf("%016x%016x", at.Unix(), i), "0000000000001000", "0000000000002000", "GET", "/orders/{id}", "acme",
			uint32(20), 400.0, 30.0, "postgresql", "shop", "SELECT * FROM users WHERE id = ?"); err != nil {
			e.t.Fatal(err)
		}
	}
	if err := batch.Send(); err != nil {
		e.t.Fatal(err)
	}
}

// TestIssueDetectorsSkipPerformanceIssues pins that a performance Issue never
// alerts (ADR 0018): the same shape that raises new_issue and
// issue_escalation for an exception raises nothing.
func TestIssueDetectorsSkipPerformanceIssues(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	// A steady week, then a jump: an exception like this escalates.
	for h := 7 * 24; h > 0; h-- {
		e.perfFindings(e.minute(0).Add(-time.Duration(h)*time.Hour), 10)
	}
	e.perfFindings(e.minute(0), 200)
	e.perfFindings(e.minute(1), 5)
	e.upkeep(4)

	var source, detector string
	var occurrences int64
	if err := e.pool.QueryRow(context.Background(), `
		SELECT i.source, i.detector, (SELECT sum(occurrences) FROM issue_environment_counts c WHERE c.issue_id = i.id)
		FROM issues i`).Scan(&source, &detector, &occurrences); err != nil {
		t.Fatal(err)
	}
	if source != "performance" || detector != perfissues.DetectorNPlusOne || occurrences != 7*24*10+205 {
		t.Fatalf("issue = %s %s with %d occurrences, want the performance Issue with %d", source, detector, occurrences, 7*24*10+205)
	}
	var rollup uint64
	if err := e.conn.QueryRow(context.Background(), `SELECT sum(occurrences) FROM api_errors_1h WHERE project_id = ? AND source = 'performance'`,
		e.seed.ProjectID).Scan(&rollup); err != nil {
		t.Fatal(err)
	}
	if rollup != 7*24*10+205 {
		t.Fatalf("hourly rollup has %d performance occurrences, want %d", rollup, 7*24*10+205)
	}
	for m := 4; m <= 8; m++ {
		e.run(m)
	}
	e.requireNoDetectorAlerts("a performance Issue")
}
