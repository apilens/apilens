package retention

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/platform/config"
)

func TestParseDays(t *testing.T) {
	for _, tc := range []struct {
		stmt string
		want int
		ok   bool
	}{
		{"CREATE TABLE apilens.api_requests (`timestamp` DateTime64(3)) ENGINE = MergeTree ORDER BY timestamp TTL toDateTime(timestamp) + toIntervalDay(90) SETTINGS ttl_only_drop_parts = 1, index_granularity = 8192", 90, true},
		{"CREATE TABLE apilens.api_requests_1h (`bucket` DateTime) ENGINE = AggregatingMergeTree ORDER BY bucket TTL bucket + toIntervalDay(400) SETTINGS index_granularity = 8192", 400, true},
		{"CREATE TABLE t (ts DateTime) ENGINE = MergeTree ORDER BY ts TTL ts + INTERVAL 7 DAY", 7, true},
		{"CREATE TABLE t (ts DateTime) ENGINE = MergeTree ORDER BY ts", 0, false},
	} {
		got, ok := ParseDays(tc.stmt)
		if got != tc.want || ok != tc.ok {
			t.Errorf("ParseDays(%q) = %d, %v; want %d, %v", tc.stmt, got, ok, tc.want, tc.ok)
		}
	}
}

func TestColumnSignal(t *testing.T) {
	var bodies Signal
	for _, s := range Signals {
		if s.Key == "bodies" {
			bodies = s
		}
	}
	got := bodies.ModifyTTL(14)
	if !strings.HasPrefix(got, "ALTER TABLE api_requests MODIFY COLUMN request_payload TTL toDateTime(timestamp) + INTERVAL 14 DAY, ") {
		t.Errorf("ModifyTTL = %q", got)
	}
	// No column TTL yet: the table's period.
	plain := "CREATE TABLE apilens.api_requests (`timestamp` DateTime64(3), `request_payload` String CODEC(ZSTD(3))) ENGINE = MergeTree ORDER BY timestamp TTL toDateTime(timestamp) + toIntervalDay(90) SETTINGS index_granularity = 8192"
	if d, ok := bodies.DaysIn(plain); d != 90 || !ok {
		t.Errorf("DaysIn(no column TTL) = %d, %v; want 90", d, ok)
	}
	// A column TTL: its period, and the table's still read as the table's.
	withTTL := "CREATE TABLE apilens.api_requests (`timestamp` DateTime64(3), `request_payload` String TTL toDateTime(timestamp) + toIntervalDay(14) CODEC(ZSTD(3))) ENGINE = MergeTree ORDER BY timestamp TTL toDateTime(timestamp) + toIntervalDay(90) SETTINGS index_granularity = 8192"
	if d, ok := bodies.DaysIn(withTTL); d != 14 || !ok {
		t.Errorf("DaysIn(column TTL) = %d, %v; want 14", d, ok)
	}
	if d, ok := Signals[0].DaysIn(withTTL); d != 90 || !ok {
		t.Errorf("requests DaysIn(with a column TTL) = %d, %v; want 90", d, ok)
	}
}

func TestModifyTTL(t *testing.T) {
	if got := Signals[0].ModifyTTL(14); got != "ALTER TABLE api_requests MODIFY TTL toDateTime(timestamp) + INTERVAL 14 DAY" {
		t.Errorf("ModifyTTL = %q", got)
	}
}

// A signal stored across tables changes them all.
func TestModifyTTLsAlso(t *testing.T) {
	var rollups Signal
	for _, s := range Signals {
		if s.Key == "rollups_1m" {
			rollups = s
		}
	}
	got := rollups.ModifyTTLs(7)
	// The dependency rollup first: the request rollup is the period read back, so it changes last.
	want := []string{
		"ALTER TABLE api_deps_1m MODIFY TTL bucket + INTERVAL 7 DAY",
		"ALTER TABLE api_requests_1m MODIFY TTL bucket + INTERVAL 7 DAY",
	}
	if !slices.Equal(got, want) {
		t.Errorf("ModifyTTLs = %q, want %q", got, want)
	}
	var logs Signal
	for _, s := range Signals {
		if s.Key == "logs" {
			logs = s
		}
	}
	// Source maps are kept as long as the logs whose stacks they read.
	if got := logs.ModifyTTLs(14); !slices.Equal(got, []string{
		"ALTER TABLE api_source_maps MODIFY TTL toDateTime(timestamp) + INTERVAL 14 DAY",
		"ALTER TABLE api_logs MODIFY TTL toDateTime(timestamp) + INTERVAL 14 DAY",
	}) {
		t.Errorf("logs: %q", got)
	}
}

// The dependency summary estimated from spans is named by its request, so it
// is kept as long as the request rows: the estimates first, the requests (the
// period read back) last.
func TestModifyTTLsRequests(t *testing.T) {
	if Signals[0].Key != "requests" {
		t.Fatalf("Signals[0] = %s, want requests", Signals[0].Key)
	}
	want := []string{
		"ALTER TABLE api_request_deps_estimated MODIFY TTL toDateTime(timestamp) + INTERVAL 14 DAY",
		"ALTER TABLE api_requests MODIFY TTL toDateTime(timestamp) + INTERVAL 14 DAY",
	}
	if got := Signals[0].ModifyTTLs(14); !slices.Equal(got, want) {
		t.Errorf("ModifyTTLs = %q, want %q", got, want)
	}
}

// Every table of the schema that expires rows is in the catalogue, so no
// table is left on the period of its CREATE statement when retention.* changes
// the signal it belongs to. A table listed here is exempt and says why.
func TestEveryTTLTableHasASignal(t *testing.T) {
	exempt := map[string]string{
		"api_errors_1m":      "exception rollups: a fixed period, not a signal of the catalogue",
		"api_errors_1h":      "exception rollups: a fixed period, not a signal of the catalogue",
		"api_request_fields": "the field catalog: a fixed period, not a signal of the catalogue",
		"api_log_fields":     "the log attribute catalog: a fixed period, not a signal of the catalogue",
	}
	known := map[string]bool{}
	for _, s := range Signals {
		known[s.Table] = true
		for _, a := range s.Also {
			known[a] = true
		}
	}
	files, err := filepath.Glob("../migrations/clickhouse/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	create := regexp.MustCompile(`(?s)CREATE TABLE IF NOT EXISTS (\w+)\s*\((.*?);`)
	drop := regexp.MustCompile(`DROP TABLE IF EXISTS (\w+);`)
	ups := map[string][]byte{}
	dropped := map[string]bool{} // tables a later migration drops (00024_drop_llm_calls.sql)
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		up, _, _ := bytes.Cut(b, []byte("-- +goose Down"))
		ups[f] = up
		for _, m := range drop.FindAllSubmatch(up, -1) {
			dropped[string(m[1])] = true
		}
	}
	for _, f := range files {
		for _, m := range create.FindAllSubmatch(ups[f], -1) {
			table := string(m[1])
			if !bytes.Contains(m[2], []byte("\nTTL ")) || known[table] || dropped[table] {
				continue
			}
			if _, ok := exempt[table]; !ok {
				t.Errorf("%s (%s) expires rows but belongs to no retention signal", table, filepath.Base(f))
			}
		}
	}
}

// A table kept with a signal under its own time column gets that column in
// its TTL: the trace index is keyed by bucket, the spans by timestamp.
func TestModifyTTLsAlsoTimeExpr(t *testing.T) {
	var spans Signal
	for _, s := range Signals {
		if s.Key == "spans" {
			spans = s
		}
	}
	want := []string{
		"ALTER TABLE api_traces MODIFY TTL bucket + INTERVAL 30 DAY",
		"ALTER TABLE api_span_attribution MODIFY TTL toDateTime(timestamp) + INTERVAL 30 DAY",
		"ALTER TABLE api_perf_issue_events MODIFY TTL toDateTime(timestamp) + INTERVAL 30 DAY",
		"ALTER TABLE api_spans MODIFY TTL toDateTime(timestamp) + INTERVAL 30 DAY",
	}
	if got := spans.ModifyTTLs(30); !slices.Equal(got, want) {
		t.Errorf("ModifyTTLs = %q, want %q", got, want)
	}
}

// TestSignalsMatchSchema keeps the catalogue in step with the TTLs the
// ClickHouse schema ends up with (the CREATE in 00001 or a later migration, then any later
// migration's MODIFY TTL) and with the retention.* defaults.
func TestSignalsMatchSchema(t *testing.T) {
	raw, err := os.ReadFile("../migrations/clickhouse/00001_telemetry.sql")
	if err != nil {
		t.Fatal(err)
	}
	files, err := filepath.Glob("../migrations/clickhouse/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(files)
	var ups [][]byte // the Up section of each migration after 00001, in order
	for _, f := range files[1:] {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		up, _, _ := bytes.Cut(b, []byte("-- +goose Down"))
		ups = append(ups, up)
	}
	defaults := map[string]int{}
	for _, b := range config.RetentionBounds {
		defaults[b.Key] = b.Default
	}
	configurable := 0
	for _, s := range Signals {
		if len(s.Columns) > 0 {
			// A column signal has no TTL in the schema: its values go with the
			// row until retention.<key> sets one (default 0, as long as the row).
			configurable++
			if d, ok := defaults[s.Key]; !ok || d != 0 {
				t.Errorf("%s: a column signal defaults to 0 (as long as its table), got %d", s.Key, d)
			}
			continue
		}
		// schemaTTL is a table's TTL in days as the migrations leave it.
		schemaTTL := func(table, expr string) (int, bool) {
			re := regexp.MustCompile(`(?s)CREATE TABLE IF NOT EXISTS ` + table + `\s*\(.*?TTL ` + regexp.QuoteMeta(expr) + ` \+ INTERVAL (\d+) DAY`)
			m := re.FindSubmatch(raw)
			for _, up := range ups { // a table created by a later migration (M7 resources)
				if m == nil {
					m = re.FindSubmatch(up)
				}
			}
			if m == nil {
				return 0, false
			}
			days, _ := strconv.Atoi(string(m[1]))
			modify := regexp.MustCompile(`ALTER TABLE ` + table + ` MODIFY TTL ` + regexp.QuoteMeta(expr) + ` \+ INTERVAL (\d+) DAY`)
			for _, up := range ups {
				for _, mm := range modify.FindAllSubmatch(up, -1) {
					days, _ = strconv.Atoi(string(mm[1]))
				}
			}
			return days, true
		}
		schemaDays, ok := schemaTTL(s.Table, s.TimeExpr)
		if !ok {
			t.Errorf("%s: no TTL on %s in the schema", s.Key, s.TimeExpr)
			continue
		}
		// A signal stored across tables keeps them all for the same period.
		for _, also := range s.Also {
			expr := s.TimeExpr
			if e, ok := s.AlsoTimeExpr[also]; ok {
				expr = e
			}
			if d, ok := schemaTTL(also, expr); !ok || d != schemaDays {
				t.Errorf("%s: table %s TTL %d days (found %v), want %d like %s", s.Key, also, d, ok, schemaDays, s.Table)
			}
		}
		want := s.FixedDays
		if s.Configurable {
			configurable++
			d, ok := defaults[s.Key]
			if !ok {
				t.Errorf("%s: configurable but no retention.%s config key", s.Key, s.Key)
			}
			want = d
		}
		if schemaDays != want {
			t.Errorf("%s: schema TTL %d days, catalogue default %d", s.Key, schemaDays, want)
		}
		if s.Label == "" || s.Covers == "" {
			t.Errorf("%s: label and covers are required", s.Key)
		}
	}
	if configurable != len(config.RetentionBounds) {
		t.Errorf("%d configurable signals, %d retention.* keys", configurable, len(config.RetentionBounds))
	}
}
