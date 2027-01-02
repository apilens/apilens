// Package logs declares the logs dataset: the api_logs rows (ADR 0025), one
// per application log of any level. It gives the query API, saved views and
// the MCP tools the fields the Logs page filters by, under the engine's one
// grammar, plus every attribute as attr.<key> (the attribute convention of
// ClickHouse migration 00029).
//
// There is no rollup: api_log_fields is a catalog of attribute keys, and the
// exception rollups (api_error_groups_*) count ERROR rows only, so neither
// can answer a query over every log.
package logs

import (
	"time"

	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Name is the dataset's name.
const Name = "logs"

const day = 24 * time.Hour

var (
	textOps   = []schema.Op{schema.OpEq, schema.OpNeq, schema.OpContains, schema.OpNContains, schema.OpExists}
	exactOps  = []schema.Op{schema.OpEq, schema.OpNeq}
	numberOps = []schema.Op{schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte, schema.OpBetween}
)

// Severity is a log's OTel severity (1-24): its own number, or for logs
// stored before severity_number existed, the number of its level. It is the
// expression the Logs page's level threshold reads.
const Severity = "if(severity_number = 0, transform(level, ['TRACE','DEBUG','INFO','WARNING','ERROR','CRITICAL'], [1,5,9,13,17,21], 9), severity_number)"

// Levels are the stored levels, lowest first.
var Levels = []string{"TRACE", "DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}

// errorLevels is the predicate of an error log.
const errorLevels = "level IN ('ERROR', 'CRITICAL')"

// Dataset returns the logs dataset. catalog lists the attribute keys seen
// (api_log_fields); nil accepts attr.<key> without listing keys.
func Dataset(catalog schema.Catalog) schema.Dataset {
	return schema.Dataset{
		Name:        Name,
		Label:       "Logs",
		Description: "Every application log of every level: one row per log, with its level, message, logger, the request and trace it was written in, and its attributes (attr.<key>). Reads raw rows.",
		Tenant:      "project_id",
		Sources: []schema.Source{
			{Table: "api_logs", Time: "timestamp", Retention: 90 * day, MaxSpan: 7 * day},
		},
		Implicit: "message",
		// log_id is a UUID; as text it orders and compares like the cursor's string key.
		Order:    []string{"timestamp DESC", "toString(log_id) DESC"},
		Cursor:   []string{"timestamp", "toString(log_id)"},
		Default:  []string{"timestamp", "level", "message", "logger", "app", "env", "trace_id", "log_id"},
		Fields:   logFields,
		Measures: logMeasures,
		Patterns: []schema.Pattern{schema.AttributePattern(catalog)},
	}
}

var logFields = []schema.Field{
	{Key: "timestamp", Label: "Time", Description: "When the log was written.", Type: schema.TypeTime, Select: "timestamp"},
	{
		Key: "level", Label: "Level", Description: "The log level: TRACE, DEBUG, INFO, WARNING, ERROR or CRITICAL (any case). For a threshold, filter severity.",
		Synonyms: []string{"log_level", "loglevel"}, Type: schema.TypeEnum, Enum: Levels, Ops: exactOps, Match: schema.MatchUpper,
		Columns: []string{"level"}, Group: "level", Select: "level", Facet: &schema.Facet{Value: "level"},
	},
	{
		Key: "severity", Label: "Severity", Description: "The OTel severity number, 1 to 24: TRACE 1, DEBUG 5, INFO 9, WARNING 13, ERROR 17, CRITICAL 21. severity >= 13 is warning and above.",
		Synonyms: []string{"severity_number"}, Type: schema.TypeNumber, Ops: numberOps, Match: schema.MatchNumber,
		Columns: []string{Severity}, Select: Severity,
	},
	{
		Key: "message", Label: "Message", Description: "The log message, with its parameters filled in.", Synonyms: []string{"msg", "text", "body"},
		Type: schema.TypeString, Ops: []schema.Op{schema.OpContains, schema.OpNContains, schema.OpEq, schema.OpNeq}, Match: schema.MatchText,
		Columns: []string{"message"}, Select: "message",
	},
	{
		Key: "template", Label: "Template", Description: "The message before its parameters were filled in, e.g. order {id} failed: logs written by the same code share it.",
		Synonyms: []string{"message_template", "pattern"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"message_template"}, Group: "message_template", Select: "message_template",
		Facet: &schema.Facet{Value: "message_template", NonEmpty: "message_template != ''", Search: "message_template ILIKE ?"},
	},
	{
		Key: "logger", Label: "Logger", Description: "The logger that wrote the log, e.g. app.payments.", Synonyms: []string{"logger_name", "source"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"logger_name"}, Group: "logger_name", Select: "logger_name",
		Facet: &schema.Facet{Value: "logger_name", NonEmpty: "logger_name != ''", Search: "logger_name ILIKE ?"},
	},
	{
		Key: "origin", Label: "Origin", Description: "What produced the log: manual, auto.log.<library> or otlp.", Type: schema.TypeString,
		Ops: textOps, Match: schema.MatchText, Columns: []string{"origin"}, Group: "origin", Select: "origin",
		Facet: &schema.Facet{Value: "origin", NonEmpty: "origin != ''", Search: "origin ILIKE ?"},
	},
	{
		Key: "app", Label: "App", Description: "The app (service) that wrote the log, by id.", Synonyms: []string{"service", "app_id"}, Type: schema.TypeUUID,
		Ops: exactOps, Match: schema.MatchUUID, Columns: []string{"app_id"}, Group: "toString(app_id)", Select: "toString(app_id)",
		Facet: &schema.Facet{Value: "toString(app_id)"},
	},
	{
		Key: "env", Label: "Environment", Description: "The environment the app reported from.", Synonyms: []string{"environment", "stage"}, Type: schema.TypeString,
		Ops: exactOps, Match: schema.MatchText, Columns: []string{"environment"}, Group: "environment", Select: "environment",
		Facet: &schema.Facet{Value: "environment"}, Aliases: []string{"environment"},
	},
	{
		Key: "method", Label: "Method", Description: "The HTTP method of the request the log was written in.", Synonyms: []string{"endpoint_method", "verb"},
		Type: schema.TypeEnum, Enum: []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, Ops: exactOps, Match: schema.MatchUpper,
		Columns: []string{"endpoint_method"}, Group: "endpoint_method", Select: "endpoint_method",
		Facet: &schema.Facet{Value: "endpoint_method", NonEmpty: "endpoint_method != ''"},
	},
	{
		Key: "path", Label: "Endpoint", Description: "The route template of the request the log was written in, e.g. /orders/{id}.", Synonyms: []string{"endpoint", "route", "endpoint_path"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"endpoint_path"}, Group: "endpoint_path", Select: "endpoint_path",
		Facet: &schema.Facet{Value: "endpoint_path", NonEmpty: "endpoint_path != ''", Search: "endpoint_path ILIKE ?"}, Aliases: []string{"endpoint"},
	},
	{
		Key: "status", Label: "Status", Description: "The HTTP status of the request the log was written in: a code (404), a class (4xx) or a range (500-503).",
		Synonyms: []string{"status_code", "http_status"}, Type: schema.TypeStatus, Ops: exactOps, Match: schema.MatchStatus, Columns: []string{"status_code"},
		Group: "toString(status_code)", Select: "status_code", Facet: &schema.Facet{Value: "toString(status_code)", NonEmpty: "status_code != 0"}, Aliases: []string{"status_code"},
	},
	{
		Key: "consumer", Label: "Consumer", Description: "The consumer of the request the log was written in: its id or its name.", Synonyms: []string{"customer", "client", "user", "consumer_id"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchTextAny, Columns: []string{"consumer_id", "consumer_name"}, Group: "consumer_id", Select: "consumer_id",
		Facet: &schema.Facet{Value: "consumer_id", Label: "argMaxIf(consumer_name, timestamp, consumer_name != '')", NonEmpty: "consumer_id != ''", Search: "(consumer_id ILIKE ? OR consumer_name ILIKE ?)"},
	},
	{
		Key: "consumer_group", Label: "Consumer group", Description: "The consumer group of the request the log was written in.", Synonyms: []string{"group", "tier", "plan"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"consumer_group"}, Group: "consumer_group", Select: "consumer_group",
		Facet: &schema.Facet{Value: "consumer_group", NonEmpty: "consumer_group != ''", Search: "consumer_group ILIKE ?"},
	},
	{
		Key: "release", Label: "Release", Description: "The release the app reported.", Synonyms: []string{"version", "deploy"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"release"}, Group: "release", Select: "release", Facet: &schema.Facet{Value: "release", NonEmpty: "release != ''", Search: "release ILIKE ?"},
	},
	{
		Key: "commit", Label: "Commit", Description: "The commit the app reported.", Synonyms: []string{"sha"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"commit"}, Group: "commit", Select: "commit", Facet: &schema.Facet{Value: "commit", NonEmpty: "commit != ''", Search: "commit ILIKE ?"},
	},
	{Key: "trace_id", Label: "Trace id", Description: "The W3C trace id the log was written in.", Synonyms: []string{"trace"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"trace_id"}, Select: "trace_id"},
	{Key: "span_id", Label: "Span id", Description: "The span the log was written in.", Synonyms: []string{"span"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"span_id"}, Select: "span_id"},
	{
		Key: "request_span_id", Label: "Request span id", Description: "The span id of the request the log was written in; with trace_id it finds that request.",
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"request_span_id"}, Select: "request_span_id",
	},
	{
		Key: "request", Label: "In a request", Description: "Whether the log was written while serving a request (true) or outside one (false).",
		Type: schema.TypeBool, Ops: []schema.Op{schema.OpEq}, Match: schema.MatchBool, Columns: []string{"(request_span_id != '')"}, Select: "request_span_id != ''",
	},
	{Key: "log_id", Label: "Log id", Description: "The log's id, the key of its detail page.", Synonyms: []string{"id"}, Type: schema.TypeString, Ops: exactOps, Match: schema.MatchText, Columns: []string{"toString(log_id)"}, Select: "toString(log_id)"},
	{Key: "payload", Label: "Payload", Description: "The log's payload: the stack trace of an exception, or the structured body the SDK sent.", Synonyms: []string{"stack", "stacktrace", "exception"}, Type: schema.TypeString, Ops: []schema.Op{schema.OpContains, schema.OpNContains}, Match: schema.MatchText, Columns: []string{"payload"}, Select: "payload"},
	{
		Key: "code_file", Label: "Code file", Description: "The source file that wrote the log, when the SDK knows.", Synonyms: []string{"file"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"code_file"}, Group: "code_file", Select: "code_file", Facet: &schema.Facet{Value: "code_file", NonEmpty: "code_file != ''", Search: "code_file ILIKE ?"},
	},
	{Key: "code_function", Label: "Code function", Description: "The function that wrote the log, when the SDK knows.", Synonyms: []string{"function"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"code_function"}, Group: "code_function", Select: "code_function"},
}

var logMeasures = []schema.Measure{
	{Key: "logs", Label: "Logs", Description: "Logs in the window.", Synonyms: []string{"count", "lines", "volume", "records"}, Raw: "count()"},
	{Key: "errors", Label: "Errors", Description: "ERROR and CRITICAL logs.", Synonyms: []string{"error_logs", "error_count"}, Raw: "countIf(" + errorLevels + ")"},
	{Key: "warnings", Label: "Warnings", Description: "WARNING logs.", Synonyms: []string{"warning_logs", "warning_count"}, Raw: "countIf(level = 'WARNING')"},
	{Key: "error_rate", Label: "Error rate", Description: "Share of logs that are ERROR or CRITICAL, 0 to 1.", Synonyms: []string{"error_share"}, Raw: "if(count() = 0, 0, countIf(" + errorLevels + ") / count())"},
	{Key: "traces", Label: "Traces", Description: "Unique traces the logs were written in.", Synonyms: []string{"unique_traces"}, Raw: "uniqIf(trace_id, trace_id != '')"},
	{Key: "consumers", Label: "Consumers", Description: "Unique consumers of the requests the logs were written in.", Synonyms: []string{"unique_consumers", "users", "customers"}, Raw: "uniqIf(consumer_id, consumer_id != '')"},
}
