-- Alert rules can watch dependencies (ADR 0012, plan P10.1), read from the
-- dependency summary every request carries (ClickHouse api_deps_1m, or
-- api_requests.dep_* with a consumer filter), never from sampled spans:
--
--   dependency_p95         p95 of the time one request spent in one
--                          dependency (all its calls to it together), ms
--   dependency_error_rate  failed dependency calls / dependency calls, 0 to 1
--   db_time_per_request    summed duration of the database calls / requests
--                          of the window, ms
--
-- All three have no data over a window whose requests carried no summary.

-- +goose Up
ALTER TABLE alert_rules
    DROP CONSTRAINT IF EXISTS alert_rules_metric_check,
    ADD CONSTRAINT alert_rules_metric_check CHECK (metric IN (
        'traffic', 'errors', 'error_rate',
        'server_errors', 'server_error_rate', 'client_errors', 'client_error_rate',
        'p50', 'p75', 'p95', 'apdex', 'unique_consumers',
        'cpu_pct_of_limit', 'memory_pct_of_limit', 'cpu_throttled_ratio',
        'event_loop_p99_ms', 'gc_pause_pct', 'oom_kills', 'restarts',
        'ai_spend_usd', 'ai_calls_per_request', 'ai_error_rate', 'ai_ttft_p95',
        'dependency_p95', 'dependency_error_rate', 'db_time_per_request'));

-- +goose Down
DELETE FROM alert_rules
    WHERE metric IN ('dependency_p95', 'dependency_error_rate', 'db_time_per_request');
ALTER TABLE alert_rules
    DROP CONSTRAINT IF EXISTS alert_rules_metric_check,
    ADD CONSTRAINT alert_rules_metric_check CHECK (metric IN (
        'traffic', 'errors', 'error_rate',
        'server_errors', 'server_error_rate', 'client_errors', 'client_error_rate',
        'p50', 'p75', 'p95', 'apdex', 'unique_consumers',
        'cpu_pct_of_limit', 'memory_pct_of_limit', 'cpu_throttled_ratio',
        'event_loop_p99_ms', 'gc_pause_pct', 'oom_kills', 'restarts',
        'ai_spend_usd', 'ai_calls_per_request', 'ai_error_rate', 'ai_ttft_p95'));
