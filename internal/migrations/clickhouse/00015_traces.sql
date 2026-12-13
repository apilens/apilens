-- api_traces: one row per trace and hour, the index behind the Traces list
-- (ADR 0012). api_spans is ordered by trace id, which finds one trace fast
-- and a time range slowly; this table is ordered by time. A materialized
-- view folds every stored span into it:
--   bucket        the hour of the span (a trace crossing an hour has a row in
--                 each; readers group by trace_id);
--   started_at, ended_at  first span start and last span end seen;
--   spans, errors         spans stored and spans that failed;
--   has_root, root_*      the span without a parent, when it was stored: its
--                 name, app, duration and status;
--   root_method, root_path, consumer_id  the request the trace served, from
--                 the attribution any of its spans carries;
--   db_*, http_*  dependency calls among the stored spans and their time.
-- It describes the spans that were kept. Spans are sampled, so counts here
-- are of stored spans, never the exact numbers: those are api_deps_*.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_traces
(
    project_id        UUID,
    bucket            DateTime('UTC'),
    trace_id          String,
    started_at        SimpleAggregateFunction(min, DateTime64(6, 'UTC')),
    ended_at          SimpleAggregateFunction(max, DateTime64(6, 'UTC')),
    spans             SimpleAggregateFunction(sum, UInt64),
    errors            SimpleAggregateFunction(sum, UInt64),
    app_ids           SimpleAggregateFunction(groupUniqArrayArray, Array(UUID)),
    services          SimpleAggregateFunction(groupUniqArrayArray, Array(String)),
    environment       SimpleAggregateFunction(max, String),
    has_root          SimpleAggregateFunction(max, UInt8),
    root_name         SimpleAggregateFunction(max, String),
    root_app_id       SimpleAggregateFunction(max, UUID),
    root_duration_ms  SimpleAggregateFunction(max, Float64),
    root_status_code  SimpleAggregateFunction(max, UInt16),
    root_error        SimpleAggregateFunction(max, UInt8),
    root_method       SimpleAggregateFunction(max, String),
    root_path         SimpleAggregateFunction(max, String),
    consumer_id       SimpleAggregateFunction(max, String),
    db_calls          SimpleAggregateFunction(sum, UInt64),
    db_ms             SimpleAggregateFunction(sum, Float64),
    http_calls        SimpleAggregateFunction(sum, UInt64),
    http_ms           SimpleAggregateFunction(sum, Float64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, bucket, trace_id)
TTL bucket + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_traces_mv TO api_traces AS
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

-- +goose Down
DROP VIEW IF EXISTS api_traces_mv;
DROP TABLE IF EXISTS api_traces;
