//go:build integration

package pipeline_test

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/testutil"
)

// A batch inserted twice with the same token (a retry after a timed-out
// attempt that ClickHouse had stored, or a spool replay after a crash) is
// stored once, and its rollups count it once.
func TestDedupTokenStoresARetriedBatchOnce(t *testing.T) {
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
	ins := pipeline.ClickHouseInserters(conn)

	project, app := uuid.New(), uuid.New()
	minute := time.Now().UTC().Truncate(time.Minute)
	rows := []pipeline.RequestRow{
		{ProjectID: project, AppID: app, Environment: "production", Timestamp: minute, Method: "GET", Path: "/a", StatusCode: 200, ResponseTimeMs: 5},
		{ProjectID: project, AppID: app, Environment: "production", Timestamp: minute, Method: "GET", Path: "/a", StatusCode: 500, ResponseTimeMs: 7, Fingerprint: "00000000000000aa", FingerprintVersion: 1},
	}
	token := uuid.NewString()
	for range 2 {
		if err := ins.Requests(pipeline.WithDedupToken(ctx, token), rows); err != nil {
			t.Fatal(err)
		}
	}
	// Another token is another batch.
	if err := ins.Requests(pipeline.WithDedupToken(ctx, uuid.NewString()), rows[:1]); err != nil {
		t.Fatal(err)
	}

	var raw, rolled uint64
	if err := conn.QueryRow(ctx, "SELECT count() FROM api_requests WHERE project_id = ?", project).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, "SELECT sum(requests) FROM api_requests_1m WHERE project_id = ?", project).Scan(&rolled); err != nil {
		t.Fatal(err)
	}
	if raw != 3 || rolled != 3 {
		t.Fatalf("api_requests = %d, api_requests_1m = %d; want 3 and 3 (the retried batch once)", raw, rolled)
	}
	var hourly, errs uint64
	if err := conn.QueryRow(ctx, "SELECT sum(requests) FROM api_requests_1h WHERE project_id = ?", project).Scan(&hourly); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, "SELECT sum(occurrences) FROM api_errors_1m WHERE project_id = ?", project).Scan(&errs); err != nil {
		t.Fatal(err)
	}
	if hourly != 3 || errs != 1 {
		t.Fatalf("api_requests_1h = %d, api_errors_1m = %d; want 3 and 1", hourly, errs)
	}
}

// Outcomes land in ingest_outcomes and fold by key.
func TestOutcomesTable(t *testing.T) {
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
	ins := pipeline.ClickHouseInserters(conn)

	project, app := uuid.New(), uuid.New()
	minute := time.Now().UTC().Truncate(time.Minute)
	row := pipeline.OutcomeRow{ProjectID: project, AppID: app, Bucket: minute, Category: "requests", Outcome: "filtered", Reason: "filtered_bot", Quantity: 3}
	for range 2 {
		if err := ins.Outcomes(ctx, []pipeline.OutcomeRow{row}); err != nil {
			t.Fatal(err)
		}
	}
	var n uint64
	if err := conn.QueryRow(ctx, "SELECT sum(quantity) FROM ingest_outcomes WHERE project_id = ? AND outcome = 'filtered'", project).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 6 {
		t.Fatalf("filtered = %d, want 6", n)
	}
}

// With ClickHouse refusing every insert, the sink spools the batch and
// answers it as stored; once inserts work, the replay stores it.
func TestSinkSpoolReplaysIntoClickHouse(t *testing.T) {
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

	var down atomic.Bool
	down.Store(true)
	real := pipeline.ClickHouseInserters(conn)
	ins := real
	ins.Logs = func(ctx context.Context, rows []pipeline.LogRow) error {
		if down.Load() {
			return errors.New("clickhouse unavailable")
		}
		return real.Logs(ctx, rows)
	}
	sink := pipeline.NewDirectSink(config.SinkConfig{
		Ack: "flush", BatchSize: 1000, FlushInterval: 20 * time.Millisecond, QueueSize: 64,
		InsertTimeout: 5 * time.Second, RetryWindow: 100 * time.Millisecond,
	}, ins, logger, pipeline.NewMetrics(nil))
	spool, err := pipeline.OpenSpool(t.TempDir(), 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	if err := sink.WithSpool(spool); err != nil {
		t.Fatal(err)
	}
	runCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { _ = sink.Run(runCtx); close(done) }()
	defer func() { stop(); <-done }()

	project := uuid.New()
	logs := []pipeline.LogRow{{ProjectID: project, AppID: uuid.New(), Environment: "production", Timestamp: time.Now().UTC(), Level: "ERROR", Message: "boom"}}
	if err := sink.SubmitLogs(ctx, logs); err != nil {
		t.Fatalf("SubmitLogs = %v, want nil (spooled)", err)
	}
	if spool.Bytes() == 0 {
		t.Fatal("nothing spooled")
	}
	down.Store(false)
	deadline := time.Now().Add(30 * time.Second)
	for {
		var n uint64
		if err := conn.QueryRow(ctx, "SELECT count() FROM api_logs WHERE project_id = ?", project).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == 1 && spool.Bytes() == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("api_logs = %d, spool bytes = %d; want the replayed row and an empty spool", n, spool.Bytes())
		}
		time.Sleep(200 * time.Millisecond)
	}
}
