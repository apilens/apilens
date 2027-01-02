// Package requests declares the core requests dataset: the api_requests rows
// and their per-minute and per-hour rollups. It is the single description of
// the request fields that the request log, its facets and timeline, the
// query API and the MCP tools all read; it replaces the per-handler field
// maps of package query.
package requests

import (
	"strconv"
	"strings"
	"time"

	"github.com/apilens/apilens/internal/analytics/fields"
	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Name is the dataset's name.
const Name = "requests"

const day = 24 * time.Hour

var (
	textOps   = []schema.Op{schema.OpEq, schema.OpNeq, schema.OpContains, schema.OpNContains, schema.OpExists}
	exactOps  = []schema.Op{schema.OpEq, schema.OpNeq}
	numberOps = []schema.Op{schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte, schema.OpBetween}
	// The operators of an extracted field (body.<path>, response.<path>, query.<name>).
	extractedOps = []schema.Op{schema.OpEq, schema.OpNeq, schema.OpContains, schema.OpNContains, schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte, schema.OpBetween, schema.OpExists}
)

// DepKindMs is the time a request row spent in dependencies of one kind: the
// sum of its summary's total_ms over the groups of that kind. kind is a
// constant, never input.
func DepKindMs(kind string) string {
	return "arraySum(arrayFilter((v, k) -> k = '" + kind + "', dep_total_ms, dep_kinds))"
}

// The rollups keep these t-digest levels; index 1 is p50, 4 p95, 5 p99
// (ClickHouse arrays count from 1).
const (
	rawQuantiles    = "quantilesTDigest(0.5, 0.75, 0.9, 0.95, 0.99)(response_time_ms)"
	rollupQuantiles = "quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95, 0.99)(latency)"
)

func quantile(i int, label string) schema.Measure {
	idx := strconv.Itoa(i)
	return schema.Measure{
		Key:         "p" + label + "_latency_ms",
		Label:       "p" + label + " response time",
		Description: "The " + label + "th percentile of response time, in milliseconds (t-digest, as every chart reads it).",
		Synonyms:    []string{"p" + label, "p" + label + "_latency", "latency_p" + label},
		Unit:        "ms",
		Raw:         "toFloat64(" + rawQuantiles + "[" + idx + "])",
		Rollup:      "toFloat64(" + rollupQuantiles + "[" + idx + "])",
	}
}

// Extracted reports whether key names an extracted field: a namespace (body,
// response, query), then its path (`.customer.id`, or `[].id` for a
// top-level array), at most fields.MaxKey bytes, no spaces.
func Extracted(key string) bool {
	if len(key) > fields.MaxKey || strings.ContainsAny(key, " \t\r\n") {
		return false
	}
	for _, ns := range []string{fields.Body, fields.Response, fields.Query} {
		for _, sep := range []string{".", "[]"} {
			if rest, ok := strings.CutPrefix(key, ns+sep); ok && (rest != "" || sep == "[]") {
				return true
			}
		}
	}
	return false
}

// LevelExpr is a request's level: error (5xx), warning (4xx), success.
const LevelExpr = "multiIf(status_code >= 500, 'error', status_code >= 400, 'warning', 'success')"

// Dataset returns the requests dataset. catalog lists the extracted fields
// (api_request_fields), attrs the custom request attributes (attr.<key>);
// nil accepts them without listing them.
func Dataset(catalog, attrs schema.Catalog) schema.Dataset {
	return schema.Dataset{
		Name:        Name,
		Label:       "API requests",
		Description: "Every request your apps served: one row per request, with its endpoint, status, response time, sizes, consumer and trace. Charts read per-minute and per-hour rollups when the filters allow.",
		Tenant:      "project_id",
		Sources: []schema.Source{
			{Table: "api_requests", Time: "timestamp", Retention: 90 * day, MaxSpan: 7 * day},
			{Table: "api_requests_1m", Time: "bucket", Grain: time.Minute, Retention: 30 * day, MaxSpan: day},
			{Table: "api_requests_1h", Time: "bucket", Grain: time.Hour, Retention: 400 * day, MaxSpan: 31 * day},
		},
		Implicit: "path",
		Order:    []string{"timestamp DESC", "trace_id DESC"},
		Cursor:   []string{"timestamp", "trace_id"},
		Default:  []string{"timestamp", "method", "path", "status", "latency", "app", "env", "consumer", "trace_id"},
		Fields:   requestFields,
		Measures: requestMeasures,
		Patterns: []schema.Pattern{{
			Prefixes:    []string{"body.", "response.", "query."},
			Description: "Fields ingest extracted from each request: body.<path> (request body), response.<path> (response body), query.<name> (URL query), e.g. body.customer.id, response.items[].sku. eq and neq read the indexed pairs; gt, lt and between the numeric values.",
			Accepts:     Extracted,
			Ops:         extractedOps,
			Match:       schema.MatchExtracted,
			Catalog:     catalog,
		}, schema.AttributePattern(attrs)},
	}
}

var requestFields = []schema.Field{
	{Key: "timestamp", Label: "Time", Description: "When the request was received.", Type: schema.TypeTime, Select: "timestamp"},
	{
		Key: "path", Label: "Endpoint", Description: "The route template the request matched, e.g. /orders/{id}. A value that is not a template also matches raw URLs containing it.",
		Synonyms: []string{"endpoint", "route", "template"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchRoute,
		Columns: []string{"path", "raw_path"}, Group: "path", Select: "path", Rollup: true,
		Facet: &schema.Facet{Value: "path", Search: "path ILIKE ?"}, Aliases: []string{"endpoint"},
	},
	{
		Key: "url", Label: "URL", Description: "The requested path with its query string, after redaction.",
		Synonyms: []string{"raw_path", "uri"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"raw_path"}, Select: "raw_path",
	},
	{
		Key: "consumer", Label: "Consumer", Description: "The consumer the SDK identified: its id or its name.",
		Synonyms: []string{"customer", "client", "user", "consumer_id"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchTextAny,
		Columns: []string{"consumer_id", "consumer_name"}, Group: "consumer_id", Select: "consumer_id",
		Facet: &schema.Facet{Value: "consumer_id", Label: "argMaxIf(consumer_name, timestamp, consumer_name != '')", NonEmpty: "consumer_id != ''", Search: "(consumer_id ILIKE ? OR consumer_name ILIKE ?)"},
	},
	{Key: "consumer_name", Label: "Consumer name", Description: "The consumer's name the SDK reported.", Type: schema.TypeString, Select: "consumer_name"},
	{
		Key: "consumer_group", Label: "Consumer group", Description: "The consumer group the SDK reported.",
		Synonyms: []string{"group", "tier", "plan"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"consumer_group"}, Group: "consumer_group", Select: "consumer_group",
		Facet: &schema.Facet{Value: "consumer_group", NonEmpty: "consumer_group != ''", Search: "consumer_group ILIKE ?"},
	},
	{
		Key: "ip", Label: "IP address", Description: "The client IP address, when captured.", Synonyms: []string{"ip_address", "client_ip"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"ip_address"}, Group: "ip_address", Select: "ip_address", Facet: &schema.Facet{Value: "ip_address", NonEmpty: "ip_address != ''", Search: "ip_address ILIKE ?"},
	},
	{Key: "user_agent", Label: "User agent", Description: "The client's User-Agent header.", Synonyms: []string{"ua", "browser"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"user_agent"}, Select: "user_agent"},
	{Key: "trace_id", Label: "Trace id", Description: "The W3C trace id of the request.", Synonyms: []string{"trace"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"trace_id"}, Select: "trace_id"},
	{
		Key: "release", Label: "Release", Description: "The release the app reported.", Synonyms: []string{"version", "deploy"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"release"}, Group: "release", Select: "release", Empty: true, Facet: &schema.Facet{Value: "release", NonEmpty: "release != ''", Search: "release ILIKE ?"},
	},
	{
		Key: "commit", Label: "Commit", Description: "The commit the app reported.", Synonyms: []string{"sha"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"commit"}, Group: "commit", Select: "commit", Empty: true, Facet: &schema.Facet{Value: "commit", NonEmpty: "commit != ''", Search: "commit ILIKE ?"},
	},
	{
		Key: "method", Label: "Method", Description: "The HTTP method, upper case.", Synonyms: []string{"verb", "http_method"}, Type: schema.TypeEnum,
		Enum: []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, Ops: exactOps, Match: schema.MatchUpper,
		Columns: []string{"method"}, Group: "method", Select: "method", Rollup: true, Facet: &schema.Facet{Value: "method"},
	},
	{
		Key: "app", Label: "App", Description: "The app (service) that served the request, by id.", Synonyms: []string{"service", "app_id"}, Type: schema.TypeUUID,
		Ops: exactOps, Match: schema.MatchUUID, Columns: []string{"app_id"}, Group: "toString(app_id)", Select: "toString(app_id)", Rollup: true,
		Facet: &schema.Facet{Value: "toString(app_id)"},
	},
	{
		Key: "env", Label: "Environment", Description: "The environment the app reported from.", Synonyms: []string{"environment", "stage"}, Type: schema.TypeString,
		Ops: exactOps, Match: schema.MatchText, Columns: []string{"environment"}, Group: "environment", Select: "environment", Rollup: true,
		Facet: &schema.Facet{Value: "environment"}, Aliases: []string{"environment"},
	},
	{
		Key: "status", Label: "Status", Description: "The HTTP status: a code (404), a class (4xx) or a range (500-503).", Synonyms: []string{"status_code", "code", "http_status"},
		Type: schema.TypeStatus, Ops: exactOps, Match: schema.MatchStatus, Columns: []string{"status_code"}, Group: "toString(status_code)", Select: "status_code",
		Facet: &schema.Facet{Value: "toString(status_code)"}, Aliases: []string{"status_code"},
	},
	{
		Key: "level", Label: "Level", Description: "The request's outcome: success (under 400), warning (4xx) or error (5xx).", Synonyms: []string{"outcome", "severity"},
		Type: schema.TypeEnum, Enum: []string{"success", "warning", "error"}, Ops: exactOps, Match: schema.MatchLevel, Columns: []string{"status_code"},
		Group: LevelExpr, Select: LevelExpr, Facet: &schema.Facet{Value: LevelExpr},
	},
	{Key: "latency", Label: "Response time", Description: "How long the request took, in milliseconds.", Synonyms: []string{"duration", "response_time", "response_time_ms", "time"}, Type: schema.TypeNumber, Unit: "ms", Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"response_time_ms"}, Select: "response_time_ms"},
	{Key: "request_size", Label: "Request size", Description: "The request body size, in bytes.", Synonyms: []string{"request_bytes"}, Type: schema.TypeNumber, Unit: "bytes", Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"request_size"}, Select: "request_size"},
	{Key: "response_size", Label: "Response size", Description: "The response body size, in bytes.", Synonyms: []string{"response_bytes"}, Type: schema.TypeNumber, Unit: "bytes", Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"response_size"}, Select: "response_size"},
	{
		Key: "db_ms", Label: "Database time", Description: "Time the request spent in database calls, in milliseconds, from its dependency summary. A request without a summary has no value and matches no bound.",
		Synonyms: []string{"database_time", "sql_time"}, Type: schema.TypeNumber, Unit: "ms", Ops: numberOps, Match: schema.MatchNumber,
		Columns: []string{DepKindMs("db")}, Guard: "notEmpty(dep_kinds)", Select: "if(empty(dep_kinds), NULL, " + DepKindMs("db") + ")",
	},
	{
		Key: "http_ms", Label: "Outbound HTTP time", Description: "Time the request spent in outbound HTTP calls, in milliseconds, from its dependency summary.",
		Synonyms: []string{"outbound_time", "external_time"}, Type: schema.TypeNumber, Unit: "ms", Ops: numberOps, Match: schema.MatchNumber,
		Columns: []string{DepKindMs("http")}, Guard: "notEmpty(dep_kinds)", Select: "if(empty(dep_kinds), NULL, " + DepKindMs("http") + ")",
	},
	{Key: "payload", Label: "Body text", Description: "Text in the request or response body (bodies are kept for sampled requests with body capture on).", Synonyms: []string{"body"}, Type: schema.TypeString, Ops: []schema.Op{schema.OpContains}, Match: schema.MatchPayload, Columns: []string{"request_payload", "response_payload"}},
	{Key: "sampled", Label: "Sampled", Description: "Whether the SDK kept the request in full (true) or sampled it out to a base record (false).", Type: schema.TypeBool, Ops: []schema.Op{schema.OpEq}, Match: schema.MatchBool, Columns: []string{"sampled"}, Select: "sampled = 1"},
}

var requestMeasures = []schema.Measure{
	{Key: "requests", Label: "Requests", Description: "Requests in the window.", Synonyms: []string{"count", "calls", "hits", "volume", "throughput"}, Raw: "count()", Rollup: "sum(requests)"},
	{Key: "client_errors", Label: "4xx", Description: "Requests answered 4xx: the caller sent a bad request.", Synonyms: []string{"4xx", "client_error_count"}, Raw: "countIf(status_code >= 400 AND status_code < 500)", Rollup: "sum(client_errors)"},
	{Key: "server_errors", Label: "5xx", Description: "Requests answered 5xx: the API failed.", Synonyms: []string{"5xx", "errors", "server_error_count", "failures"}, Raw: "countIf(status_code >= 500)", Rollup: "sum(server_errors)"},
	{Key: "error_rate", Label: "Error rate", Description: "Share of requests answered 5xx, 0 to 1: what the dashboard calls errors.", Synonyms: []string{"errors_rate", "failure_rate", "server_error_rate"}, Raw: "if(count() = 0, 0, countIf(status_code >= 500) / count())", Rollup: "if(sum(requests) = 0, 0, sum(server_errors) / sum(requests))"},
	{Key: "client_error_rate", Label: "4xx rate", Description: "Share of requests answered 4xx, 0 to 1.", Synonyms: []string{"4xx_rate"}, Raw: "if(count() = 0, 0, countIf(status_code >= 400 AND status_code < 500) / count())", Rollup: "if(sum(requests) = 0, 0, sum(client_errors) / sum(requests))"},
	quantile(1, "50"), quantile(2, "75"), quantile(3, "90"), quantile(4, "95"), quantile(5, "99"),
	{Key: "avg_latency_ms", Label: "Average response time", Description: "Mean response time, in milliseconds.", Synonyms: []string{"avg_latency", "mean_latency"}, Unit: "ms", Raw: "avg(response_time_ms)", Rollup: "if(sum(requests) = 0, 0, sum(latency_sum_ms) / sum(requests))"},
	{Key: "max_latency_ms", Label: "Slowest response time", Description: "The longest response time, in milliseconds.", Synonyms: []string{"max_latency"}, Unit: "ms", Raw: "max(response_time_ms)", Rollup: "max(latency_max_ms)"},
	{Key: "time_spent_ms", Label: "Time spent", Description: "Requests times average response time: where the API spends its time, in milliseconds.", Synonyms: []string{"total_time"}, Unit: "ms", Raw: "sum(response_time_ms)", Rollup: "sum(latency_sum_ms)"},
	{Key: "request_bytes", Label: "Bytes in", Description: "Request bytes received.", Unit: "bytes", Raw: "sum(request_size)", Rollup: "sum(request_bytes)"},
	{Key: "response_bytes", Label: "Bytes out", Description: "Response bytes sent.", Unit: "bytes", Raw: "sum(response_size)", Rollup: "sum(response_bytes)"},
	{Key: "consumers", Label: "Consumers", Description: "Unique consumers the SDK identified (read from raw requests).", Synonyms: []string{"unique_consumers", "users", "customers"}, Raw: "uniqIf(consumer_id, consumer_id != '')"},
}
