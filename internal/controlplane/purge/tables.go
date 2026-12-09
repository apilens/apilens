// Package purge removes a deleted project's data everywhere once its grace
// period has passed (D8 in #753, #796): ClickHouse telemetry, Valkey keys,
// request export files, Postgres rows and SpiceDB relationships, then moves
// the project's slug to the 30-day reservation.
package purge

// ClickHouseTables are the ClickHouse tables that hold rows keyed by
// project_id, the one list the purge deletes from. A new telemetry table
// with a project_id column must be added here: TestClickHouseTablesCoverEveryProjectTable
// fails until it is.
var ClickHouseTables = []string{
	"api_requests",    // requests
	"api_logs",        // logs
	"api_spans",       // spans
	"api_deploys",     // deploy markers
	"api_requests_1m", // per-minute rollups
	"api_requests_1h", // per-hour rollups
	"api_errors_1m",   // per-minute exception rollups by Fingerprint
	"api_errors_1h",   // per-hour exception rollups by Fingerprint
	"api_consumers",   // consumers seen
	// runtime resources (M7)
	"app_instance_resources",    // per-heartbeat CPU, memory and runtime
	"app_instance_resources_1h", // their hourly rollup
	"api_requests_instance_1m",  // per-instance request rollups
	"api_request_fields",        // the field catalog (body., response., query. paths seen)
	"api_log_fields",            // the log attribute catalog (ADR 0025)
	// LLM calls (ADR 0011)
	"api_llm_calls",         // per-call rows
	"api_llm_1m",            // per-minute rollups
	"api_llm_1h",            // per-hour rollups
	"api_llm_consumer_1h",   // per-consumer hourly rollups
	"api_llm_calls_pending", // framework-span calls not yet linked to a request
	"api_llm_calls_dead",    // framework-span calls that could not be stored
	// LLM call content (P8.1)
	"api_llm_content",       // call -> message mapping
	"api_llm_content_blobs", // messages by sha256
	// traces and dependencies (ADR 0012)
	"api_traces",  // per-trace index of api_spans
	"api_deps_1m", // per-minute dependency rollups
	"api_deps_1h", // per-hour dependency rollups
	// attribution after the fact (plan P8)
	"api_span_attribution",       // request attribution of spans that arrived without one
	"api_request_deps_estimated", // dependency summaries derived from spans
	// performance issues (ADR 0018)
	"api_perf_issue_events", // findings of the performance detectors
	// real user monitoring (ADR 0019)
	"rum_events", // browser events
	// session replay (ADR 0020)
	"rum_replay_segments", // recordings of browser sessions
}
