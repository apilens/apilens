package alerts

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// Metric is alert_rules.metric: what a rule aggregates over its window.
// The catalogue matches Apitally's alert metrics.
type Metric string

// The metrics alert_rules accepts. Over a rule's window (requests of the
// rule's app and environment, narrowed by its filters):
const (
	// MetricTraffic is the number of requests.
	MetricTraffic Metric = "traffic"
	// MetricErrors is the number of requests answered 4xx or 5xx.
	MetricErrors Metric = "errors"
	// MetricErrorRate is errors / requests, a fraction from 0 to 1.
	MetricErrorRate Metric = "error_rate"
	// MetricServerErrors is the number of requests answered 5xx.
	MetricServerErrors Metric = "server_errors"
	// MetricServerErrorRate is server errors / requests, from 0 to 1.
	MetricServerErrorRate Metric = "server_error_rate"
	// MetricClientErrors is the number of requests answered 4xx.
	MetricClientErrors Metric = "client_errors"
	// MetricClientErrorRate is client errors / requests, from 0 to 1.
	MetricClientErrorRate Metric = "client_error_rate"
	// MetricP50 is the median response time in milliseconds.
	MetricP50 Metric = "p50"
	// MetricP75 is the 75th percentile response time in milliseconds.
	MetricP75 Metric = "p75"
	// MetricP95 is the 95th percentile response time in milliseconds.
	MetricP95 Metric = "p95"
	// MetricApdex is the Apdex score from 0 to 1, with the threshold T of
	// each request's endpoint, else its app, else 500 ms (as the dashboard).
	MetricApdex Metric = "apdex"
	// MetricUniqueConsumers is the number of distinct identified consumers.
	MetricUniqueConsumers Metric = "unique_consumers"
)

// The resource metrics (M7) read the SDK heartbeats' runtime resources
// (ClickHouse app_instance_resources) of the rule's app and environment
// instead of its requests; filters do not apply to them. A container metric
// is one series per container_id however many workers report it (an
// instance without a container_id is its own series), a process metric one
// series per instance. The gauges are aggregated per series over the window
// and then over the series by the rule's Aggregation (max by default).
const (
	// MetricCPUPctOfLimit is CPU use as a percent of the CPU limit, 0 to
	// 100: the container's where reported, else the process's.
	MetricCPUPctOfLimit Metric = "cpu_pct_of_limit"
	// MetricMemoryPctOfLimit is the container's memory working set as a
	// percent of its memory limit, 0 to 100.
	MetricMemoryPctOfLimit Metric = "memory_pct_of_limit"
	// MetricCPUThrottledRatio is the fraction of the container's CPU
	// periods that were throttled, 0 to 1.
	MetricCPUThrottledRatio Metric = "cpu_throttled_ratio"
	// MetricEventLoopP99 is the Node.js event-loop delay p99 in ms.
	MetricEventLoopP99 Metric = "event_loop_p99_ms"
	// MetricGCPausePct is the time a process spent in GC pauses as a
	// percent of the heartbeat window, 0 to 100 (JVM, Node.js and Python).
	MetricGCPausePct Metric = "gc_pause_pct"
	// MetricOOMKills is the number of OOM kills the containers recorded
	// (cgroup memory.events oom_kill), each container counted once.
	MetricOOMKills Metric = "oom_kills"
	// MetricRestarts is the number of restarts the server inferred (restart,
	// oom and suspected_oom instance events); the workers of a container
	// replaced together count once.
	MetricRestarts Metric = "restarts"
)

// The AI metrics (ADR 0011, plan P9.3) read the LLM calls of the rule's app
// and environment (ClickHouse api_llm_calls), narrowed by its filters: the
// endpoint whose requests made the calls, the consumer and the consumer
// group they were made for. Calls are never sampled, so the values are
// exact.
const (
	// MetricAISpendUSD is what the window's LLM calls cost, in USD, priced
	// at read time as the dashboard prices them: a gateway's reported cost
	// first, else the project's price override, else the catalog's list
	// price. Calls with no known price add nothing and are counted in
	// Result.Unpriced; a window whose calls are all unpriced has no value,
	// not 0. 0 without calls. A failed call that reported no usage costs $0.
	// Known limits, as on the dashboard: read from the minute rollup (no
	// consumer filter), a successful call that reported no usage inside a
	// price group that has usage adds $0 instead of counting as unpriced,
	// and a call stored twice (two ingest replicas) is charged twice.
	MetricAISpendUSD Metric = "ai_spend_usd"
	// MetricAICallsPerRequest is the most LLM calls one request made in
	// the window, for runaway agent loops (spec D1). The SDKs keep 500
	// calls per request and fold the rest into an overflow row per price
	// key, so a loop past the cap reads a little above 500. 0 without calls.
	MetricAICallsPerRequest Metric = "ai_calls_per_request"
	// MetricAIErrorRate is failed calls / calls, from 0 to 1.
	MetricAIErrorRate Metric = "ai_error_rate"
	// MetricAITTFTP95 is the 95th percentile time to first token of the
	// window's streamed calls, in ms; no data without streamed calls.
	MetricAITTFTP95 Metric = "ai_ttft_p95"
)

// The dependency metrics (ADR 0012, plan P10.1) read the dependency summary
// every request carries (the database and outbound HTTP calls the SDK
// counted before sampling), of the rule's app and environment, narrowed by
// its filters. Without a consumer or group filter they read the minute
// rollup api_deps_1m; with one, the same summary on the request rows
// (api_requests.dep_*), which the rollup is built from. Never spans: spans
// are sampled, the summary is not, so the values are exact. A dependency is
// one (kind, system, target, operation) group, e.g. db postgresql orders
// SELECT. An app whose SDK sends no summary has no data, never 0.
const (
	// MetricDependencyP95 is the 95th percentile of the time one request
	// spent in one dependency (all its calls to it together), in ms, over
	// every request and dependency pair of the window. It is not a per-call
	// percentile: the summary keeps a total per request and dependency, not
	// each call. No data without a request that called a dependency.
	MetricDependencyP95 Metric = "dependency_p95"
	// MetricDependencyErrorRate is failed dependency calls / dependency
	// calls, from 0 to 1. No data without dependency calls.
	MetricDependencyErrorRate Metric = "dependency_error_rate"
	// MetricDBTimePerRequest is the summed duration of the database calls
	// (dependencies of kind db) over the number of requests in the window,
	// in ms. The denominator is every request of the scope, whether or not
	// it called a database (api_requests_1m, or the request rows with a
	// consumer filter), so it is the mean database time of a request. No
	// data without requests, or when none of them carried a dependency
	// summary (an SDK that does not send one); 0 when the requests called
	// dependencies but no database.
	MetricDBTimePerRequest Metric = "db_time_per_request"
)

// The log metrics (ADR 0025) count the application logs of the rule's app
// and environment at or above a level (logs.go). They are counts: 0 over a
// window without such logs.
const (
	// MetricLogErrors is the number of logs at error or above.
	MetricLogErrors Metric = "log_errors"
	// MetricLogWarnings is the number of logs at warning or above.
	MetricLogWarnings Metric = "log_warnings"
)

// RequestMetrics lists the metrics over requests, in catalogue order.
var RequestMetrics = []Metric{
	MetricTraffic, MetricErrors, MetricErrorRate,
	MetricServerErrors, MetricServerErrorRate, MetricClientErrors, MetricClientErrorRate,
	MetricP50, MetricP75, MetricP95, MetricApdex, MetricUniqueConsumers,
}

// ResourceMetrics lists the metrics over runtime resources, in catalogue
// order.
var ResourceMetrics = []Metric{
	MetricCPUPctOfLimit, MetricMemoryPctOfLimit, MetricCPUThrottledRatio,
	MetricEventLoopP99, MetricGCPausePct, MetricOOMKills, MetricRestarts,
}

// AIMetrics lists the metrics over LLM calls, in catalogue order.
var AIMetrics = []Metric{MetricAISpendUSD, MetricAICallsPerRequest, MetricAIErrorRate, MetricAITTFTP95}

// DependencyMetrics lists the metrics over the requests' dependency
// summaries, in catalogue order.
var DependencyMetrics = []Metric{MetricDependencyP95, MetricDependencyErrorRate, MetricDBTimePerRequest}

// LogMetrics lists the metrics over application logs, in catalogue order.
var LogMetrics = []Metric{MetricLogErrors, MetricLogWarnings}

// Metrics lists every metric, in catalogue order.
var Metrics = slices.Concat(RequestMetrics, ResourceMetrics, AIMetrics, DependencyMetrics, LogMetrics)

// Valid reports whether m is a metric alert_rules accepts.
func (m Metric) Valid() bool {
	for _, v := range Metrics {
		if m == v {
			return true
		}
	}
	return false
}

// IsResource reports whether m reads runtime resources, not requests.
func (m Metric) IsResource() bool { return slices.Contains(ResourceMetrics, m) }

// IsAI reports whether m reads LLM calls, not requests.
func (m Metric) IsAI() bool { return slices.Contains(AIMetrics, m) }

// IsDependency reports whether m reads the requests' dependency summaries.
func (m Metric) IsDependency() bool { return slices.Contains(DependencyMetrics, m) }

// IsLog reports whether m counts application logs.
func (m Metric) IsLog() bool { return slices.Contains(LogMetrics, m) }

// IsGauge reports whether m is a resource gauge, aggregated over instances
// by the rule's Aggregation. The resource counts are totals.
func (m Metric) IsGauge() bool {
	return m.IsResource() && m != MetricOOMKills && m != MetricRestarts
}

// IsPercent reports whether m is a percent from 0 to 100.
func (m Metric) IsPercent() bool {
	return m == MetricCPUPctOfLimit || m == MetricMemoryPctOfLimit || m == MetricGCPausePct
}

// countLike reports whether m is a count, which is 0 (not "no data") over a
// window without requests. The resource counts are not: they are 0 only
// over a window with resource rows (see Evaluator.Evaluate).
func (m Metric) countLike() bool {
	switch m {
	case MetricTraffic, MetricErrors, MetricServerErrors, MetricClientErrors, MetricUniqueConsumers,
		MetricAISpendUSD, MetricAICallsPerRequest, MetricLogErrors, MetricLogWarnings:
		return true
	}
	return false
}

// IsRate reports whether m is a fraction from 0 to 1: of the requests, of
// the CPU periods for cpu_throttled_ratio, of the LLM calls for
// ai_error_rate, or of the dependency calls for dependency_error_rate.
func (m Metric) IsRate() bool {
	return m == MetricErrorRate || m == MetricServerErrorRate || m == MetricClientErrorRate || m == MetricCPUThrottledRatio ||
		m == MetricAIErrorRate || m == MetricDependencyErrorRate
}

// Aggregation is alert_rules.aggregation: how a resource gauge combines
// over the instances (series) of the app. Request metrics and the resource
// counts ignore it.
type Aggregation string

// The aggregations alert_rules accepts.
const (
	// AggregationMax is the worst series: each series' peak (the gauges'
	// max) over the window, the highest of them. The default.
	AggregationMax Aggregation = "max"
	// AggregationAvg is each series' average (the gauges' avg) over the
	// window, averaged over the series.
	AggregationAvg Aggregation = "avg"
)

// Valid reports whether a is an aggregation alert_rules accepts.
func (a Aggregation) Valid() bool { return a == AggregationMax || a == AggregationAvg }

// Condition is alert_rules.condition: how a value compares to the
// threshold for the rule to be breached.
type Condition string

// The conditions alert_rules accepts.
const (
	ConditionGT  Condition = "gt"
	ConditionGTE Condition = "gte"
	ConditionLT  Condition = "lt"
	ConditionLTE Condition = "lte"
)

// Valid reports whether c is a condition alert_rules accepts.
func (c Condition) Valid() bool {
	switch c {
	case ConditionGT, ConditionGTE, ConditionLT, ConditionLTE:
		return true
	}
	return false
}

// Breached reports whether value compares to threshold by c. A nil value
// (no data) never breaches.
func (c Condition) Breached(value *float64, threshold float64) bool {
	if value == nil {
		return false
	}
	v := *value
	switch c {
	case ConditionGT:
		return v > threshold
	case ConditionGTE:
		return v >= threshold
	case ConditionLT:
		return v < threshold
	case ConditionLTE:
		return v <= threshold
	}
	return false
}

// Filters is alert_rules.filters: what narrows the requests a rule counts.
// Every key is optional.
//
//   - consumer: a consumer id, as the SDK reports it.
//   - group: a consumer group name, as the SDK reports it (consumer_group
//     on each request); the requests tagged with it are counted.
//   - endpoint: "METHOD /route/{template}" or just "/route/{template}" for
//     every method, matching the endpoint path the dashboard shows.
type Filters struct {
	Consumer string `json:"consumer,omitempty"`
	Group    string `json:"group,omitempty"`
	Endpoint string `json:"endpoint,omitempty"`
}

// ErrInvalidFilters is returned for filters that are not a JSON object of
// strings.
var ErrInvalidFilters = errors.New("alerts: rule filters must be a JSON object of strings")

// ParseFilters decodes alert_rules.filters. Unknown keys are ignored.
func ParseFilters(b []byte) (Filters, error) {
	var f Filters
	if len(b) == 0 {
		return f, nil
	}
	if !isJSONObject(b) {
		return f, ErrInvalidFilters
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return f, fmt.Errorf("%w: %w", ErrInvalidFilters, err)
	}
	return f, nil
}

// endpoint splits the endpoint filter into method ("" for any) and path.
func (f Filters) endpoint() (method, path string) {
	e := strings.TrimSpace(f.Endpoint)
	if m, p, ok := strings.Cut(e, " "); ok && !strings.HasPrefix(m, "/") {
		return strings.ToUpper(m), strings.TrimSpace(p)
	}
	return "", e
}

// byConsumer reports whether f narrows by consumer or consumer group,
// which the per-minute rollup cannot answer.
func (f Filters) byConsumer() bool { return f.Consumer != "" || f.Group != "" }

// Window is the minute-aligned span a rule aggregates over: [Start, End).
type Window struct {
	Start, End time.Time
}

// WindowAt is the window of windowS seconds ending at the start of the
// minute of now, so the minute still being written is left out. windowS is
// rounded up to whole minutes.
func WindowAt(now time.Time, windowS int32) Window {
	end := now.UTC().Truncate(time.Minute)
	minutes := (int64(windowS) + 59) / 60
	if minutes < 1 {
		minutes = 1
	}
	return Window{Start: end.Add(-time.Duration(minutes) * time.Minute), End: end}
}
