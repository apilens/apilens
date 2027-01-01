// Package spans declares the spans dataset: the api_spans rows (ADR 0012),
// one per stored span of a trace, with every attribute as attr.<key> (the
// attribute convention of ClickHouse migration 00029).
//
// Spans are sampled: a stored span stands for sampling_weight calls (ADR
// 0018). Every measure here that counts or sums weighs by it, with the
// estimators the trace pages use (package query, span_estimates.go, reads
// the expressions below): a count is sum(w), a sum is sum(w * x), quantiles
// are weighted. stored_spans and traces count what is stored.
//
// There is no rollup. api_traces folds spans per trace and hour: its rows
// are traces, not spans, and it counts stored spans unweighted, so it
// answers no span measure and keeps none of the span fields a query filters
// by. The planner's rollups are time buckets of the dataset's own rows.
package spans

import (
	"time"

	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Name is the dataset's name.
const Name = "spans"

const day = 24 * time.Hour

// The span estimators (ADR 0018), shared with the trace pages.
const (
	// Count is the estimated number of calls the stored spans stand for.
	Count = "sum(sampling_weight)"
	// Variance is the Horvitz-Thompson variance of Count: zero exactly when
	// every weight is 1.
	Variance = "sum(sampling_weight * sampling_weight - sampling_weight)"
	// WeightArg is a span's weight as the integer a weighted quantile takes.
	WeightArg = "toUInt32(greatest(1, round(sampling_weight)))"
	// Quantiles is the weighted p50, p95 and p99 of the span duration. It
	// reads a value some span had, to within 0.4%.
	Quantiles = "quantilesBFloat16Weighted(0.5, 0.95, 0.99)(duration_ms, " + WeightArg + ")"
)

var (
	textOps   = []schema.Op{schema.OpEq, schema.OpNeq, schema.OpContains, schema.OpNContains, schema.OpExists}
	exactOps  = []schema.Op{schema.OpEq, schema.OpNeq}
	numberOps = []schema.Op{schema.OpGt, schema.OpGte, schema.OpLt, schema.OpLte, schema.OpBetween}
)

// errorCount is the estimated number of failed calls.
const errorCount = "sumIf(sampling_weight, status = 'error')"

func quantile(i, label string) schema.Measure {
	return schema.Measure{
		Key:         "p" + label + "_duration_ms",
		Label:       "p" + label + " duration",
		Description: "The " + label + "th percentile of span duration, in milliseconds, weighted by sampling_weight.",
		Synonyms:    []string{"p" + label, "p" + label + "_latency_ms", "latency_p" + label},
		Unit:        "ms",
		Raw:         "toFloat64(" + Quantiles + "[" + i + "])",
	}
}

// Dataset returns the spans dataset. catalog lists the attribute keys seen;
// nil accepts attr.<key> without listing keys.
func Dataset(catalog schema.Catalog) schema.Dataset {
	return schema.Dataset{
		Name:  Name,
		Label: "Spans",
		Description: "Every stored span of every trace: one row per span, with its name, kind, service, duration, status, the dependency it called and its attributes (attr.<key>). " +
			"Spans are sampled: counts and sums are estimates weighted by sampling_weight; stored_spans counts what is stored. Reads raw rows.",
		Tenant: "project_id",
		Sources: []schema.Source{
			{Table: "api_spans", Time: "timestamp", Retention: 90 * day, MaxSpan: 7 * day},
		},
		Implicit: "name",
		// The keyset is milliseconds (the cursor's precision) then the span id;
		// ordering by the same truncated time keeps pages from skipping spans
		// that share a millisecond.
		Order:    []string{"toDateTime64(timestamp, 3) DESC", "span_id DESC"},
		Cursor:   []string{"toDateTime64(timestamp, 3)", "span_id"},
		Default:  []string{"timestamp", "name", "kind", "service", "duration", "status", "trace_id", "span_id"},
		Fields:   spanFields,
		Measures: spanMeasures,
		Patterns: []schema.Pattern{schema.AttributePattern(catalog)},
		Count:    Count,
	}
}

var spanFields = []schema.Field{
	{Key: "timestamp", Label: "Time", Description: "When the span started.", Type: schema.TypeTime, Select: "timestamp"},
	{
		Key: "name", Label: "Name", Description: "The span's name, e.g. GET /orders/{id} or SELECT orders.", Synonyms: []string{"span_name", "operation"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"name"}, Group: "name", Select: "name",
		Facet: &schema.Facet{Value: "name", NonEmpty: "name != ''", Search: "name ILIKE ?"},
	},
	{
		Key: "kind", Label: "Kind", Description: "The span kind: server, client, internal, producer or consumer.", Synonyms: []string{"span_kind"},
		Type: schema.TypeEnum, Enum: []string{"server", "client", "internal", "producer", "consumer"}, Ops: exactOps, Match: schema.MatchText,
		Columns: []string{"kind"}, Group: "kind", Select: "kind", Facet: &schema.Facet{Value: "kind"},
	},
	{
		Key: "service", Label: "Service", Description: "The service.name the span reported.", Synonyms: []string{"service_name"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"service_name"}, Group: "service_name", Select: "service_name",
		Facet: &schema.Facet{Value: "service_name", NonEmpty: "service_name != ''", Search: "service_name ILIKE ?"},
	},
	{
		Key: "app", Label: "App", Description: "The app that sent the span, by id.", Synonyms: []string{"app_id"}, Type: schema.TypeUUID,
		Ops: exactOps, Match: schema.MatchUUID, Columns: []string{"app_id"}, Group: "toString(app_id)", Select: "toString(app_id)",
		Facet: &schema.Facet{Value: "toString(app_id)"},
	},
	{
		Key: "env", Label: "Environment", Description: "The environment the app reported from.", Synonyms: []string{"environment", "stage"}, Type: schema.TypeString,
		Ops: exactOps, Match: schema.MatchText, Columns: []string{"environment"}, Group: "environment", Select: "environment",
		Facet: &schema.Facet{Value: "environment"}, Aliases: []string{"environment"},
	},
	{
		Key: "duration", Label: "Duration", Description: "How long the span took, in milliseconds.", Synonyms: []string{"duration_ms", "latency", "time"},
		Type: schema.TypeNumber, Unit: "ms", Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"duration_ms"}, Select: "duration_ms",
	},
	{
		Key: "status", Label: "Status", Description: "The span's outcome: ok or error.", Synonyms: []string{"outcome", "span_status"},
		Type: schema.TypeEnum, Enum: []string{"ok", "error"}, Ops: exactOps, Match: schema.MatchText,
		Columns: []string{"status"}, Group: "status", Select: "status", Facet: &schema.Facet{Value: "status"},
	},
	{
		Key: "status_code", Label: "HTTP status", Description: "The HTTP status the span recorded: a code (404), a class (4xx) or a range (500-503).", Synonyms: []string{"http_status", "code"},
		Type: schema.TypeStatus, Ops: exactOps, Match: schema.MatchStatus, Columns: []string{"status_code"}, Group: "toString(status_code)", Select: "status_code",
		Facet: &schema.Facet{Value: "toString(status_code)", NonEmpty: "status_code != 0"},
	},
	{Key: "status_message", Label: "Status message", Description: "Why the span failed, as it reported.", Synonyms: []string{"error_message"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"status_message"}, Select: "status_message"},
	{Key: "trace_id", Label: "Trace id", Description: "The W3C trace id.", Synonyms: []string{"trace"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"trace_id"}, Select: "trace_id"},
	{Key: "span_id", Label: "Span id", Description: "The span's id.", Synonyms: []string{"span", "id"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"span_id"}, Select: "span_id"},
	{Key: "parent_span_id", Label: "Parent span id", Description: "The parent span's id; empty for a root span.", Synonyms: []string{"parent"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"parent_span_id"}, Select: "parent_span_id"},
	{
		Key: "root", Label: "Root", Description: "Whether the span is the root of its trace (it has no parent).", Synonyms: []string{"is_root"},
		Type: schema.TypeBool, Ops: []schema.Op{schema.OpEq}, Match: schema.MatchBool, Columns: []string{"(parent_span_id = '')"}, Select: "parent_span_id = ''",
	},
	{
		Key: "root_method", Label: "Request method", Description: "The HTTP method of the request the trace served.", Synonyms: []string{"method"},
		Type: schema.TypeEnum, Enum: []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, Ops: exactOps, Match: schema.MatchUpper,
		Columns: []string{"root_method"}, Group: "root_method", Select: "root_method", Facet: &schema.Facet{Value: "root_method", NonEmpty: "root_method != ''"},
	},
	{
		Key: "root_path", Label: "Request endpoint", Description: "The route template of the request the trace served, e.g. /orders/{id}.", Synonyms: []string{"endpoint", "path", "route"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"root_path"}, Group: "root_path", Select: "root_path",
		Facet: &schema.Facet{Value: "root_path", NonEmpty: "root_path != ''", Search: "root_path ILIKE ?"},
	},
	{
		Key: "consumer", Label: "Consumer", Description: "The consumer of the request the trace served.", Synonyms: []string{"consumer_id", "customer", "user"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"consumer_id"}, Group: "consumer_id", Select: "consumer_id",
		Facet: &schema.Facet{Value: "consumer_id", NonEmpty: "consumer_id != ''", Search: "consumer_id ILIKE ?"},
	},
	{
		Key: "consumer_group", Label: "Consumer group", Description: "The consumer group of the request the trace served.", Synonyms: []string{"group", "tier", "plan"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"consumer_group"}, Group: "consumer_group", Select: "consumer_group",
		Facet: &schema.Facet{Value: "consumer_group", NonEmpty: "consumer_group != ''", Search: "consumer_group ILIKE ?"},
	},
	{
		Key: "dep_kind", Label: "Dependency kind", Description: "What the span called, when it is a dependency call: db, http, cache, queue and so on; empty otherwise.", Synonyms: []string{"dependency", "dependency_kind"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"dep_kind"}, Group: "dep_kind", Select: "dep_kind",
		Facet: &schema.Facet{Value: "dep_kind", NonEmpty: "dep_kind != ''"},
	},
	{
		Key: "dep_system", Label: "Dependency system", Description: "The called system, e.g. postgresql, redis.", Synonyms: []string{"db_system", "dependency_system"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"dep_system"}, Group: "dep_system", Select: "dep_system",
		Facet: &schema.Facet{Value: "dep_system", NonEmpty: "dep_system != ''", Search: "dep_system ILIKE ?"},
	},
	{
		Key: "dep_target", Label: "Dependency target", Description: "The called target: a host, a database or a queue.", Synonyms: []string{"target", "host"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"dep_target"}, Group: "dep_target", Select: "dep_target",
		Facet: &schema.Facet{Value: "dep_target", NonEmpty: "dep_target != ''", Search: "dep_target ILIKE ?"},
	},
	{
		Key: "dep_operation", Label: "Dependency operation", Description: "The operation called, e.g. SELECT or GET.", Synonyms: []string{"db_operation"},
		Type: schema.TypeString, Ops: textOps, Match: schema.MatchText, Columns: []string{"dep_operation"}, Group: "dep_operation", Select: "dep_operation",
		Facet: &schema.Facet{Value: "dep_operation", NonEmpty: "dep_operation != ''", Search: "dep_operation ILIKE ?"},
	},
	{
		Key: "release", Label: "Release", Description: "The release the app reported.", Synonyms: []string{"version", "deploy"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"release"}, Group: "release", Select: "release", Facet: &schema.Facet{Value: "release", NonEmpty: "release != ''", Search: "release ILIKE ?"},
	},
	{
		Key: "commit", Label: "Commit", Description: "The commit the app reported.", Synonyms: []string{"sha"}, Type: schema.TypeString, Ops: textOps, Match: schema.MatchText,
		Columns: []string{"commit"}, Group: "commit", Select: "commit", Facet: &schema.Facet{Value: "commit", NonEmpty: "commit != ''", Search: "commit ILIKE ?"},
	},
	{
		Key: "sampling_weight", Label: "Sampling weight", Description: "The calls this stored span stands for: 1 / the probability its request's detail was kept.", Synonyms: []string{"weight"},
		Type: schema.TypeNumber, Ops: numberOps, Match: schema.MatchNumber, Columns: []string{"sampling_weight"}, Select: "sampling_weight",
	},
}

var spanMeasures = []schema.Measure{
	{Key: "spans", Label: "Spans", Description: "Estimated calls: each stored span counts its sampling_weight.", Synonyms: []string{"count", "calls", "volume", "throughput"}, Raw: Count},
	{Key: "stored_spans", Label: "Stored spans", Description: "Spans stored, unweighted: the samples behind every estimate.", Synonyms: []string{"samples", "sampled_spans"}, Raw: "count()"},
	{Key: "spans_margin", Label: "Spans margin", Description: "The 95% half-width of spans: zero when nothing was extrapolated.", Synonyms: []string{"margin", "count_margin"}, Raw: "1.96 * sqrt(" + Variance + ")"},
	{Key: "errors", Label: "Errors", Description: "Estimated failed calls (status error), weighted.", Synonyms: []string{"failures", "error_count"}, Raw: errorCount},
	{Key: "error_rate", Label: "Error rate", Description: "Estimated share of calls that failed, 0 to 1.", Synonyms: []string{"failure_rate"}, Raw: "if(" + Count + " = 0, 0, " + errorCount + " / " + Count + ")"},
	quantile("1", "50"), quantile("2", "95"), quantile("3", "99"),
	{Key: "avg_duration_ms", Label: "Average duration", Description: "Mean span duration, in milliseconds, weighted.", Synonyms: []string{"avg_duration", "mean_duration", "avg_latency_ms"}, Unit: "ms", Raw: "if(" + Count + " = 0, 0, sum(sampling_weight * duration_ms) / " + Count + ")"},
	{Key: "max_duration_ms", Label: "Longest duration", Description: "The longest stored span, in milliseconds.", Synonyms: []string{"max_duration", "max_latency_ms"}, Unit: "ms", Raw: "max(duration_ms)"},
	{Key: "time_spent_ms", Label: "Time spent", Description: "Estimated total time in these calls, in milliseconds: sum(weight × duration).", Synonyms: []string{"total_time"}, Unit: "ms", Raw: "sum(sampling_weight * duration_ms)"},
	{Key: "traces", Label: "Traces", Description: "Unique traces among the stored spans.", Synonyms: []string{"unique_traces"}, Raw: "uniq(trace_id)"},
}
