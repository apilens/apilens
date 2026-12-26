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

// A log with the ADR 0025 columns round-trips, and its attribute keys reach
// the api_log_fields catalog with the numeric ones counted.
func TestLogColumnsAndFieldCatalog(t *testing.T) {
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

	project, app, id := uuid.New(), uuid.New(), uuid.Must(uuid.NewV7())
	now := time.Now().UTC().Truncate(time.Millisecond)
	row := pipeline.LogRow{
		ProjectID: project, AppID: app, Environment: "production", Timestamp: now,
		Level: "INFO", Message: "Charge declined for order 42", LoggerName: "billing.charge",
		TraceID: "4bf92f3577b34da6a3ce929d0e0e4736", SpanID: "00f067aa0ba902b7",
		Attributes: map[string]string{"gateway": "stripe", "order_id": "42"},
		LogID:      id, SeverityNumber: 9, MessageTemplate: "Charge declined for order {order_id}",
		Origin: "auto.log.stdlib", RequestSpanID: "a3ce929d0e0e4736",
		AttrNumber: map[string]float64{"order_id": 42},
		CodeFile:   "billing/charge.py", CodeLine: 88, CodeFunction: "charge",
	}
	if err := sink.SubmitLogs(ctx, []pipeline.LogRow{row}); err != nil {
		t.Fatal(err)
	}

	var gotID uuid.UUID
	var sev uint8
	var tmpl, origin, reqSpan, file, fn string
	var line uint32
	var num map[string]float64
	err = conn.QueryRow(ctx, `SELECT log_id, severity_number, message_template, origin, request_span_id,
		attr_number, code_file, code_line, code_function FROM api_logs WHERE project_id = ?`, project).
		Scan(&gotID, &sev, &tmpl, &origin, &reqSpan, &num, &file, &line, &fn)
	if err != nil {
		t.Fatal(err)
	}
	if gotID != id || sev != 9 || tmpl != row.MessageTemplate || origin != row.Origin || reqSpan != row.RequestSpanID ||
		num["order_id"] != 42 || file != row.CodeFile || line != 88 || fn != "charge" {
		t.Errorf("round trip = %v %d %q %q %q %v %q %d %q", gotID, sev, tmpl, origin, reqSpan, num, file, line, fn)
	}

	rows, err := conn.Query(ctx, `SELECT field, sum(seen), sum(numeric_seen) FROM api_log_fields
		WHERE project_id = ? GROUP BY field ORDER BY field`, project)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	got := map[string][2]uint64{}
	for rows.Next() {
		var f string
		var seen, numeric uint64
		if err := rows.Scan(&f, &seen, &numeric); err != nil {
			t.Fatal(err)
		}
		got[f] = [2]uint64{seen, numeric}
	}
	if got["gateway"] != [2]uint64{1, 0} || got["order_id"] != [2]uint64{1, 1} {
		t.Errorf("api_log_fields = %v", got)
	}
}
