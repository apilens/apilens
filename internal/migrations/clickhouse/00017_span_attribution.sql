-- Attribution after the fact (ADR 0012, plan P8). An SDK stamps its spans
-- with the request they ran in; an OpenTelemetry span arrives without it.
-- api_spans is a plain MergeTree: a stored span is never rewritten. What the
-- trace attribution job (internal/llmreconcile) finds out later is therefore
-- kept beside the spans, in tables whose rows are replaced by version.
--
-- api_span_attribution: one row per span that arrived without attribution.
-- A materialized view queues the span (attribution '', version 0); the job
-- writes a newer version when it knows:
--   attribution  ''         queued, not looked at yet (or still waiting);
--                'request'  linked to a stored request of the project:
--                           root_method, root_path, consumer_id and
--                           consumer_group are that request's;
--                'none'     no request found within the job's timeout.
-- Read it with FINAL (or argMax by version); a span has one row per key.
-- A second view folds the 'request' rows into api_traces, so the trace
-- index gets the endpoint and consumer of an OpenTelemetry trace.
--
-- api_traces.attribution: 'request', 'job' or '' for the trace, the greatest
-- value any of its spans carries ('request' wins over 'job').
--
-- api_request_deps_estimated: the dependency summary of a request whose SDK
-- sent none (dep_kinds empty on its api_requests row), derived from the
-- dependency spans stored under it. Same parallel arrays as api_requests;
-- the request is named by (project_id, trace_id, span_id).
--   estimated  always 1: spans are sampled and capped, so these numbers are
--              a lower bound, never the exact ones of api_deps_*;
--   spans      dependency spans the estimate was built from;
--   truncated  1 when the trace had more spans than the job reads.
-- Each time more spans of the request are linked the job writes the whole
-- summary again with a newer version. It never feeds api_deps_1m/1h and a
-- request with an SDK summary never gets a row.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_span_attribution
(
    project_id      UUID,
    app_id          UUID,
    environment     LowCardinality(String),
    timestamp       DateTime64(6, 'UTC'),
    trace_id        String,
    span_id         String,
    parent_span_id  String,
    received_at     DateTime64(3, 'UTC'),
    root_method     LowCardinality(String),
    root_path       String,
    consumer_id     String,
    consumer_group  LowCardinality(String),
    attribution     LowCardinality(String),
    version         UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toDate(timestamp)
ORDER BY (project_id, trace_id, span_id)
TTL toDateTime(timestamp) + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_span_attribution_queue_mv TO api_span_attribution AS
SELECT
    project_id, app_id, environment, timestamp, trace_id, span_id, parent_span_id,
    now64(3, 'UTC') AS received_at
FROM api_spans
WHERE api_spans.attribution = '';

ALTER TABLE api_traces ADD COLUMN IF NOT EXISTS attribution SimpleAggregateFunction(max, String);

ALTER TABLE api_traces_mv MODIFY QUERY
SELECT
    project_id,
    toStartOfHour(timestamp) AS bucket,
    trace_id,
    min(timestamp) AS started_at,
    max(addMicroseconds(timestamp, toInt64(least(duration_ms, 86400000) * 1000))) AS ended_at,
    count() AS spans,
    countIf(status = 'error') AS errors,
    groupUniqArray(app_id) AS app_ids,
    groupUniqArrayIf(toString(service_name), service_name != '') AS services,
    max(toString(api_spans.environment)) AS environment,
    max(toUInt8(parent_span_id = '')) AS has_root,
    max(if(parent_span_id = '', name, '')) AS root_name,
    max(if(parent_span_id = '', app_id, toUUID('00000000-0000-0000-0000-000000000000'))) AS root_app_id,
    max(if(parent_span_id = '', duration_ms, 0)) AS root_duration_ms,
    max(if(parent_span_id = '', status_code, 0)) AS root_status_code,
    max(toUInt8(parent_span_id = '' AND status = 'error')) AS root_error,
    max(toString(api_spans.root_method)) AS root_method,
    max(api_spans.root_path) AS root_path,
    max(api_spans.consumer_id) AS consumer_id,
    countIf(dep_kind = 'db') AS db_calls,
    sumIf(duration_ms, dep_kind = 'db') AS db_ms,
    countIf(dep_kind = 'http') AS http_calls,
    sumIf(duration_ms, dep_kind = 'http') AS http_ms,
    max(toString(api_spans.attribution)) AS attribution
FROM api_spans
GROUP BY project_id, bucket, trace_id;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_traces_attribution_mv TO api_traces AS
SELECT
    project_id,
    toStartOfHour(timestamp) AS bucket,
    trace_id,
    min(timestamp) AS started_at,
    max(timestamp) AS ended_at,
    max(toString(api_span_attribution.root_method)) AS root_method,
    max(api_span_attribution.root_path) AS root_path,
    max(api_span_attribution.consumer_id) AS consumer_id,
    max(toString(api_span_attribution.attribution)) AS attribution
FROM api_span_attribution
WHERE api_span_attribution.attribution = 'request'
GROUP BY project_id, bucket, trace_id;

CREATE TABLE IF NOT EXISTS api_request_deps_estimated
(
    project_id      UUID,
    app_id          UUID,
    environment     LowCardinality(String),
    timestamp       DateTime64(3, 'UTC'),
    trace_id        String,
    span_id         String,
    method          LowCardinality(String),
    path            String,
    dep_kinds       Array(LowCardinality(String)),
    dep_systems     Array(LowCardinality(String)),
    dep_targets     Array(String),
    dep_operations  Array(LowCardinality(String)),
    dep_calls       Array(UInt32),
    dep_total_ms    Array(Float64),
    dep_max_ms      Array(Float64),
    dep_errors      Array(UInt32),
    estimated       UInt8 DEFAULT 1,
    spans           UInt32,
    truncated       UInt8,
    version         UInt64
)
ENGINE = ReplacingMergeTree(version)
PARTITION BY toDate(timestamp)
ORDER BY (project_id, trace_id, span_id)
TTL toDateTime(timestamp) + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

-- +goose Down
DROP TABLE IF EXISTS api_request_deps_estimated;
DROP VIEW IF EXISTS api_traces_attribution_mv;
ALTER TABLE api_traces_mv MODIFY QUERY
SELECT
    project_id,
    toStartOfHour(timestamp) AS bucket,
    trace_id,
    min(timestamp) AS started_at,
    max(addMicroseconds(timestamp, toInt64(least(duration_ms, 86400000) * 1000))) AS ended_at,
    count() AS spans,
    countIf(status = 'error') AS errors,
    groupUniqArray(app_id) AS app_ids,
    groupUniqArrayIf(toString(service_name), service_name != '') AS services,
    max(toString(api_spans.environment)) AS environment,
    max(toUInt8(parent_span_id = '')) AS has_root,
    max(if(parent_span_id = '', name, '')) AS root_name,
    max(if(parent_span_id = '', app_id, toUUID('00000000-0000-0000-0000-000000000000'))) AS root_app_id,
    max(if(parent_span_id = '', duration_ms, 0)) AS root_duration_ms,
    max(if(parent_span_id = '', status_code, 0)) AS root_status_code,
    max(toUInt8(parent_span_id = '' AND status = 'error')) AS root_error,
    max(toString(api_spans.root_method)) AS root_method,
    max(api_spans.root_path) AS root_path,
    max(api_spans.consumer_id) AS consumer_id,
    countIf(dep_kind = 'db') AS db_calls,
    sumIf(duration_ms, dep_kind = 'db') AS db_ms,
    countIf(dep_kind = 'http') AS http_calls,
    sumIf(duration_ms, dep_kind = 'http') AS http_ms
FROM api_spans
GROUP BY project_id, bucket, trace_id;
ALTER TABLE api_traces DROP COLUMN IF EXISTS attribution;
DROP VIEW IF EXISTS api_span_attribution_queue_mv;
DROP TABLE IF EXISTS api_span_attribution;
