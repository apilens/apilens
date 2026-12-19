//go:build integration

package query_test

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
)

// TestLogsReadSpeed loads APILENS_LOGBENCH_ROWS application logs spread over
// 24 hours, with a request for every fifth log's trace, and times the reads
// the Logs page makes through the real handlers. It is skipped unless the
// variable is set, so `task test:integration` never runs it.
//
//	APILENS_LOGBENCH_ROWS=10000000 go test -count=1 -tags=integration -timeout 60m \
//	  -run TestLogsReadSpeed -v ./internal/query/
//
// APILENS_LOGBENCH_RUNS (default 20) is the number of timed runs per read and
// APILENS_LOGBENCH_TARGET_MS (default 1000) the p95 each read must stay under.
// The results table is logged; see docs/benchmarks/logs-read-speed.md.
func TestLogsReadSpeed(t *testing.T) {
	rows := envInt(t, "APILENS_LOGBENCH_ROWS", 0)
	if rows == 0 {
		t.Skip("set APILENS_LOGBENCH_ROWS to run the logs read-speed check")
	}
	runs := envInt(t, "APILENS_LOGBENCH_RUNS", 20)
	targetMs := envInt(t, "APILENS_LOGBENCH_TARGET_MS", 1000)

	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	const logsPerTrace = 5
	const spreadMs = 23*3600*1000 + 50*60*1000 // 23h50m, ending a minute ago
	traces := rows / logsPerTrace
	end := time.Now().Add(-time.Minute).UnixMilli()
	// A log's timestamp, and the trace and span ids of log number n.
	at := func(n string) string {
		return fmt.Sprintf("fromUnixTimestamp64Milli(toInt64(%d) - intDiv(toUInt64(%s) * %d, %d), 'UTC')", end, n, spreadMs, rows)
	}
	traceID := func(k string) string {
		return fmt.Sprintf("lower(concat(hex(cityHash64(%[1]s)), hex(cityHash64(%[1]s, 1))))", k)
	}
	spanID := func(k string) string { return fmt.Sprintf("lower(hex(cityHash64(%s, 2)))", k) }

	// Level mix of an INFO-default app: 0.8% ERROR, 0.2% CRITICAL, 4% WARNING,
	// 70% INFO, 20% DEBUG, 5% TRACE (rounded to the nearest tenth of a percent).
	const roll = "cityHash64(number, 3) % 1000"
	level := fmt.Sprintf("multiIf(%[1]s < 8, 'ERROR', %[1]s < 10, 'CRITICAL', %[1]s < 50, 'WARNING', %[1]s < 750, 'INFO', %[1]s < 950, 'DEBUG', 'TRACE')", roll)
	severity := fmt.Sprintf("multiIf(%[1]s < 8, 17, %[1]s < 10, 21, %[1]s < 50, 13, %[1]s < 750, 9, %[1]s < 950, 5, 1)", roll)

	loadStart := time.Now()
	const chunk = 1_000_000
	for from := 0; from < rows; from += chunk {
		n := min(chunk, rows-from)
		k := fmt.Sprintf("intDiv(number, %d)", logsPerTrace)
		q := fmt.Sprintf(`INSERT INTO api_logs (project_id, app_id, environment, timestamp, level, severity_number, message,
				message_template, logger_name, origin, endpoint_method, endpoint_path, status_code, trace_id, span_id,
				request_span_id, log_id, attributes, attr_number, release)
			SELECT '%s', '%s', 'production', %s, %s, %s,
				concat('handled order ', toString(cityHash64(number, 4) %% 100000), ' for customer ', toString(cityHash64(number, 5) %% 5000)),
				'handled order {order_id} for customer {customer_id}',
				arrayElement(['orders', 'billing', 'cache', 'auth', 'worker'], 1 + cityHash64(number, 6) %% 5),
				'auto.log.logging', 'POST', '/orders/{id}', 200, %s, %s, %s, generateUUIDv7(),
				map('customer_id', toString(cityHash64(number, 5) %% 5000), 'region', arrayElement(['eu', 'us', 'ap'], 1 + cityHash64(number, 7) %% 3)),
				map('attempt', toFloat64(cityHash64(number, 8) %% 3)), 'v1'
			FROM numbers(%d, %d)`,
			mine.ProjectID, mine.AppID, at("number"), level, severity, traceID(k), spanID(k), spanID(k), from, n)
		if err := conn.Exec(ctx, q); err != nil {
			t.Fatalf("load logs from %d: %v", from, err)
		}
	}
	for from := 0; from < traces; from += chunk {
		n := min(chunk, traces-from)
		// The request starts 50 ms before the oldest log of its trace.
		start := fmt.Sprintf("(number * %d + %d)", logsPerTrace, logsPerTrace-1)
		q := fmt.Sprintf(`INSERT INTO api_requests (project_id, app_id, environment, timestamp, method, path, raw_path, status_code,
				response_time_ms, consumer_id, consumer_name, trace_id, span_id, sampled)
			SELECT '%s', '%s', 'production', %s - toIntervalMillisecond(50), 'POST', '/orders/{id}', concat('/orders/', toString(number)), 200,
				12.5, toString(cityHash64(number, 9) %% 500), 'consumer', %s, %s, 1
			FROM numbers(%d, %d)`,
			mine.ProjectID, mine.AppID, at(start), traceID("number"), spanID("number"), from, n)
		if err := conn.Exec(ctx, q); err != nil {
			t.Fatalf("load requests from %d: %v", from, err)
		}
	}
	if err := conn.Exec(ctx, "OPTIMIZE TABLE api_logs FINAL"); err != nil {
		t.Fatal(err)
	}
	t.Logf("loaded %d logs and %d requests in %s", rows, traces, time.Since(loadStart).Round(time.Second))

	var rowCount, bytesOnDisk uint64
	if err := conn.QueryRow(ctx, "SELECT sum(rows), sum(bytes_on_disk) FROM system.parts WHERE active AND table = 'api_logs'").Scan(&rowCount, &bytesOnDisk); err != nil {
		t.Fatal(err)
	}
	t.Logf("api_logs: %d rows, %.2f GiB on disk", rowCount, float64(bytesOnDisk)/(1<<30))

	// Traces to look up: spread across the day, a different one every run.
	sample, err := conn.Query(ctx, fmt.Sprintf("SELECT %s FROM (SELECT (number * 7919 + 13) %% %d AS k FROM numbers(%d))", traceID("k"), traces, runs))
	if err != nil {
		t.Fatal(err)
	}
	var sampled []string
	for sample.Next() {
		var id string
		if err := sample.Scan(&id); err != nil {
			t.Fatal(err)
		}
		sampled = append(sampled, id)
	}
	_ = sample.Close()

	// The id of one log of each sampled trace, for the log detail read.
	var logIDs []string
	for _, id := range sampled {
		var l logList
		if code := get(mine.ReadKey, "/api/v1/logs?range=24h&limit=1&filter=trace_id:eq:"+id, &l); code != http.StatusOK || len(l.Logs) != 1 {
			t.Fatalf("trace %s: status %d, %d logs", id, code, len(l.Logs))
		}
		logIDs = append(logIDs, l.Logs[0].ID)
	}

	var first logList
	if code := get(mine.ReadKey, "/api/v1/logs?range=24h&limit=200", &first); code != http.StatusOK || first.NextCursor == "" {
		t.Fatalf("first page: status %d, cursor %q", code, first.NextCursor)
	}

	type read struct {
		name string
		path func(i int) string
	}
	same := func(p string) func(int) string { return func(int) string { return p } }
	reads := []read{
		{"list, newest first, all levels (limit 200)", same("/api/v1/logs?range=24h&limit=200")},
		{"list, page 2 (cursor)", same("/api/v1/logs?range=24h&limit=200&cursor=" + first.NextCursor)},
		{"list, level >= info", same("/api/v1/logs?range=24h&limit=200&filter=level:gte:info")},
		{"list, level >= warning", same("/api/v1/logs?range=24h&limit=200&filter=level:gte:warning")},
		{"list, level = error", same("/api/v1/logs?range=24h&limit=200&filter=level:eq:error")},
		{"trace lookup, GET /traces/{id}", func(i int) string { return "/api/v1/traces/" + sampled[i%len(sampled)] }},
		{"trace lookup, logs filter trace_id", func(i int) string {
			return "/api/v1/logs?range=24h&limit=200&filter=trace_id:eq:" + sampled[i%len(sampled)]
		}},
		{"request lookup, GET /logs/{id} (log + its request)", func(i int) string { return "/api/v1/logs/" + logIDs[i%len(logIDs)] }},
		{"timeline, 24 h", same("/api/v1/logs/timeline?range=24h")},
		{"facets, level", same("/api/v1/logs/facets?range=24h&field=level")},
	}
	gated := map[string]bool{ // the four reads the release gate names
		reads[0].name: true, reads[3].name: true, reads[5].name: true, reads[7].name: true,
	}

	t.Logf("target: p95 < %d ms per gated read (*), %d runs each, %d rows over 24 h", targetMs, runs, rows)
	t.Logf("| read | cold ms | p50 ms | p95 ms | max ms | rows read | MiB read |")
	t.Logf("|---|---|---|---|---|---|---|")
	for _, r := range reads {
		if err := conn.Exec(ctx, "SYSTEM DROP MARK CACHE"); err != nil {
			t.Fatal(err)
		}
		if err := conn.Exec(ctx, "SYSTEM DROP UNCOMPRESSED CACHE"); err != nil {
			t.Fatal(err)
		}
		var ms []float64
		for i := range runs + 1 {
			path := r.path(i)
			begin := time.Now()
			if code := get(mine.ReadKey, path, nil); code != http.StatusOK {
				t.Fatalf("%s: status %d", r.name, code)
			}
			ms = append(ms, float64(time.Since(begin).Microseconds())/1000)
		}
		cold, warm := ms[0], slices.Clone(ms[1:])
		slices.Sort(warm)
		p50, p95, worst := percentile(warm, 0.50), percentile(warm, 0.95), warm[len(warm)-1]
		readRows, readBytes := lastQueryRead(t, ctx, conn)
		mark := ""
		if gated[r.name] {
			mark = " *"
		}
		t.Logf("| %s%s | %.0f | %.0f | %.0f | %.0f | %d | %.1f |", r.name, mark, cold, p50, p95, worst, readRows, float64(readBytes)/(1<<20))
		if gated[r.name] && p95 >= float64(targetMs) {
			t.Errorf("FAIL %s: p95 %.0f ms is not under the %d ms target", r.name, p95, targetMs)
		}
	}
}

func percentile(sorted []float64, p float64) float64 {
	return sorted[min(len(sorted)-1, int(float64(len(sorted))*p))]
}

// lastQueryRead is what ClickHouse read for the last finished SELECT on
// api_logs or api_requests the handlers ran, from system.query_log.
func lastQueryRead(t *testing.T, ctx context.Context, conn driver.Conn) (rows, bytes uint64) {
	t.Helper()
	if err := conn.Exec(ctx, "SYSTEM FLUSH LOGS"); err != nil {
		t.Logf("flush logs: %v", err)
		return 0, 0
	}
	err := conn.QueryRow(ctx, `SELECT read_rows, read_bytes FROM system.query_log
		WHERE type = 'QueryFinish' AND query_kind = 'Select' AND (query LIKE '%FROM api_logs%' OR query LIKE '%FROM api_requests%')
			AND query NOT LIKE '%system.%'
		ORDER BY event_time_microseconds DESC LIMIT 1`).Scan(&rows, &bytes)
	if err != nil {
		t.Logf("query log: %v", err)
	}
	return rows, bytes
}

func envInt(t *testing.T, name string, def int) int {
	t.Helper()
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		t.Fatalf("%s = %q, want a non-negative integer", name, v)
	}
	return n
}
