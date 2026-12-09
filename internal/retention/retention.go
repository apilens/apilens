// Package retention describes how long ClickHouse keeps each telemetry
// signal: the tables, their TTL expressions and the labels the API shows
// (D10). The periods live in the table TTLs; `apilens migrate` sets them from
// the retention.* config and the query role reads them back from
// system.tables, so what the API reports is what ClickHouse enforces.
package retention

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/apilens/apilens/internal/platform/config"
)

// Signal is one kind of stored telemetry with its own retention.
type Signal struct {
	// Key is the API identifier and, when Configurable, the retention.*
	// config key.
	Key string
	// Table is the ClickHouse table whose TTL holds the period.
	Table string
	// TimeExpr is the left side of the TTL expression (the row's time).
	TimeExpr string
	// Label and Covers are the human description the API returns.
	Label, Covers string
	// Configurable reports whether an install may change the period
	// through retention.<Key>.
	Configurable bool
	// FixedDays is the period of a signal that is not configurable.
	FixedDays int
	// Columns, when set, makes the period a column TTL on those columns of
	// Table instead of the table TTL: the rows stay for the table's period,
	// the values in these columns go back to empty after this one.
	Columns []string
	// Also are tables kept for the same period with the same TTL
	// expression as Table (a signal stored across tables, such as LLM
	// content and its message blobs). Table holds the period read back.
	Also []string
	// AlsoTimeExpr is the TTL expression of a table in Also whose time
	// column differs from Table's (a rollup of the signal keyed by bucket).
	AlsoTimeExpr map[string]string
}

// Signals lists every signal in display order.
var Signals = []Signal{
	{Key: "requests", Table: "api_requests", TimeExpr: "toDateTime(timestamp)", Configurable: true,
		// A dependency summary estimated from spans belongs to its request row.
		Also:  []string{"api_request_deps_estimated"},
		Label: "Requests", Covers: "Individual requests: the request log, request detail with headers and bodies, each request's database and outbound time, consumers and exports."},
	{Key: "logs", Table: "api_logs", TimeExpr: "toDateTime(timestamp)", Configurable: true,
		Label: "Logs", Covers: "Application log records sent by the SDK, shown with a request's trace."},
	{Key: "spans", Table: "api_spans", TimeExpr: "toDateTime(timestamp)", Configurable: true,
		// The trace index, the attribution found later for a span and the
		// performance findings that point at spans live as long as the span
		// they describe.
		Also: []string{"api_traces", "api_span_attribution", "api_perf_issue_events"}, AlsoTimeExpr: map[string]string{"api_traces": "bucket"},
		Label: "Spans", Covers: "Trace spans: the waterfall in request detail, the list of traces and the stored calls of a dependency."},
	{Key: "rollups_1m", Table: "api_requests_1m", TimeExpr: "bucket", Configurable: true, Also: []string{"api_deps_1m"},
		Label: "Per-minute metrics", Covers: "Per-minute traffic, error, latency and dependency-time aggregates behind short-range charts."},
	{Key: "rollups_1h", Table: "api_requests_1h", TimeExpr: "bucket", Configurable: true, Also: []string{"api_deps_1h"},
		Label: "Hourly metrics", Covers: "Hourly traffic, error, latency and dependency-time aggregates behind long-range charts."},
	{Key: "resources", Table: "app_instance_resources", TimeExpr: "toDateTime(ts)", Configurable: true,
		Label: "Runtime resources", Covers: "Per-minute CPU, memory and runtime health of each SDK process and its container."},
	{Key: "resources_1h", Table: "app_instance_resources_1h", TimeExpr: "bucket", Configurable: true,
		Label: "Hourly runtime resources", Covers: "Hourly CPU, memory and runtime aggregates behind long-range resource charts."},
	{Key: "llm_calls", Table: "api_llm_calls", TimeExpr: "toDateTime(timestamp)", Configurable: true,
		Label: "AI calls", Covers: "Individual LLM calls: tokens, model, latency and the request, endpoint and consumer that made them."},
	{Key: "llm_rollups_1m", Table: "api_llm_1m", TimeExpr: "bucket", Configurable: true,
		Label: "Per-minute AI metrics", Covers: "Per-minute AI tokens, cost and latency per endpoint and model behind short-range charts."},
	{Key: "llm_rollups_1h", Table: "api_llm_1h", TimeExpr: "bucket", Configurable: true,
		Label: "Hourly AI metrics", Covers: "Hourly AI tokens, cost and latency per endpoint and model behind long-range charts."},
	{Key: "llm_consumer_rollups_1h", Table: "api_llm_consumer_1h", TimeExpr: "bucket", Configurable: true,
		Label: "Hourly AI metrics by consumer", Covers: "Hourly AI tokens and cost per consumer behind AI spend by consumer."},
	{Key: "llm_calls_pending", Table: "api_llm_calls_pending", TimeExpr: "toDate(timestamp)", FixedDays: 9,
		Label: "AI calls being linked", Covers: "AI calls reported by framework spans, held until they are linked to their request (normally within minutes)."},
	{Key: "llm_calls_dead", Table: "api_llm_calls_dead", TimeExpr: "toDateTime(dead_at)", FixedDays: 30,
		Label: "AI calls that could not be stored", Covers: "AI calls from framework spans that could not be stored on their own, kept with the error for an operator."},
	{Key: "llm_content", Table: "api_llm_content", Also: []string{"api_llm_content_blobs"}, TimeExpr: "toDateTime(timestamp)", Configurable: true,
		Label: "AI prompts and replies", Covers: "The messages and replies of LLM calls, stored only when an SDK captures content and the project allows it."},
	{Key: "rum_events", Table: "rum_events", TimeExpr: "toDateTime(timestamp)", Configurable: true,
		Label: "Browser events", Covers: "Page views, web vitals, fetch and XHR calls and uncaught errors sent by the browser SDK."},
	{Key: "rum_replays", Table: "rum_replay_segments", TimeExpr: "toDateTime(first_timestamp)", Configurable: true,
		Label: "Session replays", Covers: "Recordings of browser sessions, sent only by apps that turn session replay on in the browser SDK."},
	{Key: "instance_rollups_1m", Table: "api_requests_instance_1m", TimeExpr: "bucket", FixedDays: 30,
		Label: "Per-instance request metrics", Covers: "Per-minute traffic, error and latency of each SDK process, next to its runtime resources."},
	{Key: "deploys", Table: "api_deploys", TimeExpr: "toDateTime(deployed_at)", FixedDays: 400,
		Label: "Deploys", Covers: "Deploy markers on charts and the deploy comparison."},
	{Key: "bodies", Table: "api_requests", TimeExpr: "toDateTime(timestamp)", Configurable: true, Columns: BodyColumns,
		Label: "Bodies and headers", Covers: "Request and response bodies and headers, and the body, response and query fields searched in them; the request itself stays for the Requests period."},
}

// BodyColumns are the api_requests columns the bodies period applies to.
var BodyColumns = []string{
	"request_payload", "response_payload", "request_headers", "response_headers",
	"field_keys", "field_values", "field_pairs", "number_keys", "number_values",
}

// Days returns the period the config asks for: retention.<Key> for a
// configurable signal, FixedDays otherwise.
func (s Signal) Days(cfg config.RetentionConfig) int {
	if s.Configurable {
		return cfg.Days(s.Key)
	}
	return s.FixedDays
}

// ModifyTTL is the DDL that sets the signal's period to days: the table TTL,
// or one column TTL per column of a column signal.
func (s Signal) ModifyTTL(days int) string {
	if len(s.Columns) == 0 {
		return fmt.Sprintf("ALTER TABLE %s MODIFY TTL %s + INTERVAL %d DAY", s.Table, s.TimeExpr, days)
	}
	parts := make([]string, len(s.Columns))
	for i, c := range s.Columns {
		parts[i] = fmt.Sprintf("MODIFY COLUMN %s TTL %s + INTERVAL %d DAY", c, s.TimeExpr, days)
	}
	return "ALTER TABLE " + s.Table + " " + strings.Join(parts, ", ")
}

// ModifyTTLs is the DDL that sets the signal's period to days on every
// table in Also, then on Table. Table is the period read back, so it changes
// last: a run stopped halfway leaves Table at its old period, and the next
// run sees the change still to make.
func (s Signal) ModifyTTLs(days int) []string {
	out := make([]string, 0, len(s.Also)+1)
	for _, t := range s.Also {
		sib := s
		sib.Table, sib.Also = t, nil
		if expr, ok := s.AlsoTimeExpr[t]; ok {
			sib.TimeExpr = expr
		}
		out = append(out, sib.ModifyTTL(days))
	}
	return append(out, s.ModifyTTL(days))
}

// DaysIn reads the signal's period from its table's CREATE statement: the
// table TTL, or for a column signal its first column's TTL, which is the
// table TTL while no column TTL is set (the values go with the row).
func (s Signal) DaysIn(createTable string) (int, bool) {
	if len(s.Columns) > 0 {
		re := regexp.MustCompile("`" + regexp.QuoteMeta(s.Columns[0]) + "` [^`]*?\\bTTL\\s+[^`]*?\\+\\s*(?:toIntervalDay\\((\\d+)\\)|INTERVAL\\s+(\\d+)\\s+DAY)")
		if m := re.FindStringSubmatch(tableColumns(createTable)); m != nil {
			v := m[1]
			if v == "" {
				v = m[2]
			}
			if n, err := strconv.Atoi(v); err == nil {
				return n, true
			}
		}
	}
	return ParseDays(createTable)
}

// tableColumns is the column list of a CREATE statement (before ENGINE).
func tableColumns(createTable string) string {
	if i := strings.Index(createTable, ") ENGINE"); i >= 0 {
		return createTable[:i]
	}
	return createTable
}

// TablesQuery reads the CREATE statements of every signal table in the
// current database; scan (name, create_table_query) and pass each statement
// to ParseDays.
var TablesQuery = func() string {
	var names []string
	for _, s := range Signals {
		names = append(names, "'"+s.Table+"'")
		for _, t := range s.Also {
			names = append(names, "'"+t+"'")
		}
	}
	return "SELECT name, create_table_query FROM system.tables WHERE database = currentDatabase() AND name IN (" +
		strings.Join(names, ", ") + ")"
}()

// ttlRE matches the table TTL in the statement ClickHouse stores, which
// normalizes `INTERVAL n DAY` to toIntervalDay(n).
var ttlRE = regexp.MustCompile(`\bTTL\s+.*?\+\s*(?:toIntervalDay\((\d+)\)|INTERVAL\s+(\d+)\s+DAY)`)

// ParseDays extracts the table TTL in days from a CREATE TABLE statement,
// read after ENGINE so a column TTL is never taken for it.
func ParseDays(createTable string) (int, bool) {
	if i := strings.Index(createTable, "ENGINE"); i >= 0 {
		createTable = createTable[i:]
	}
	m := ttlRE.FindStringSubmatch(createTable)
	if m == nil {
		return 0, false
	}
	v := m[1]
	if v == "" {
		v = m[2]
	}
	n, err := strconv.Atoi(v)
	return n, err == nil
}
