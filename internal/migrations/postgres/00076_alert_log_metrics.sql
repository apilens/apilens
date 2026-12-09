-- Alert rules can watch application logs (ADR 0025), read from ClickHouse
-- api_logs for the rule's app and environment, narrowed by its endpoint,
-- consumer and group filters (the request each log was written in):
--
--   log_errors    logs at error or above in the window
--   log_warnings  logs at warning or above in the window
--
-- Both are counts: 0 over a window without such logs.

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
        'dependency_p95', 'dependency_error_rate', 'db_time_per_request',
        'log_errors', 'log_warnings'));

-- +goose Down
DELETE FROM alert_rules WHERE metric IN ('log_errors', 'log_warnings');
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
