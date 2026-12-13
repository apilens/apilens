-- Application logs of every level (ADR 0025). api_logs is widened, not
-- replaced, so the exception rollups, Issues and the trace timeline read it
-- as before:
--
--   log_id            a UUIDv7 per log, stamped at ingest when the SDK sent
--                     none; the key of the log detail and of a deep link
--   severity_number   OTel 1-24; threshold filters (level >= warning) use it
--   message_template  the message before its parameters were filled in, so
--                     logs can be grouped by what code wrote them
--   origin            what produced the log: manual, auto.log.<library>, otlp
--   request_span_id   the span id of the api_requests row the log was written
--                     in; (trace_id, request_span_id) finds that request and
--                     its headers and bodies, which are never copied here
--   attr_number       the attributes whose value is a number, for > < and
--                     averages; they stay in attributes as text as well
--   code_*            where the log was written, when the SDK knows
--
-- Logs stored before this migration have a zero log_id, severity 0 and no
-- request link; readers fall back to the level and the trace.
--
-- api_log_fields is the attribute catalog the filter bar and the field list
-- suggest from: per project, app and day, each attribute key seen, how
-- often, how often with a number, and when last.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_logs
    ADD COLUMN IF NOT EXISTS log_id           UUID,
    ADD COLUMN IF NOT EXISTS severity_number  UInt8,
    ADD COLUMN IF NOT EXISTS message_template String CODEC(ZSTD(3)),
    ADD COLUMN IF NOT EXISTS origin           LowCardinality(String),
    ADD COLUMN IF NOT EXISTS request_span_id  String,
    ADD COLUMN IF NOT EXISTS attr_number      Map(LowCardinality(String), Float64) CODEC(ZSTD(3)),
    ADD COLUMN IF NOT EXISTS code_file        String,
    ADD COLUMN IF NOT EXISTS code_line        UInt32,
    ADD COLUMN IF NOT EXISTS code_function    String;

ALTER TABLE api_logs ADD INDEX IF NOT EXISTS idx_log_id log_id TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_logs ADD INDEX IF NOT EXISTS idx_request_span_id request_span_id TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_logs ADD INDEX IF NOT EXISTS idx_logger_name logger_name TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_logs ADD INDEX IF NOT EXISTS idx_message_template message_template TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 4;
ALTER TABLE api_logs ADD INDEX IF NOT EXISTS idx_attr_keys mapKeys(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_logs ADD INDEX IF NOT EXISTS idx_attr_values mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;

CREATE TABLE IF NOT EXISTS api_log_fields
(
    project_id    UUID,
    app_id        UUID,
    field         String,
    day           Date,
    seen          SimpleAggregateFunction(sum, UInt64),
    numeric_seen  SimpleAggregateFunction(sum, UInt64),
    last_seen     SimpleAggregateFunction(max, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(day)
ORDER BY (project_id, app_id, field, day)
TTL day + INTERVAL 30 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_log_fields_mv TO api_log_fields AS
SELECT
    project_id,
    app_id,
    f AS field,
    toDate(timestamp) AS day,
    count() AS seen,
    countIf(mapContains(attr_number, f)) AS numeric_seen,
    max(timestamp) AS last_seen
FROM api_logs
ARRAY JOIN mapKeys(attributes) AS f
GROUP BY project_id, app_id, field, day;

-- +goose Down
DROP VIEW IF EXISTS api_log_fields_mv;
DROP TABLE IF EXISTS api_log_fields;
ALTER TABLE api_logs DROP INDEX IF EXISTS idx_attr_values;
ALTER TABLE api_logs DROP INDEX IF EXISTS idx_attr_keys;
ALTER TABLE api_logs DROP INDEX IF EXISTS idx_message_template;
ALTER TABLE api_logs DROP INDEX IF EXISTS idx_logger_name;
ALTER TABLE api_logs DROP INDEX IF EXISTS idx_request_span_id;
ALTER TABLE api_logs DROP INDEX IF EXISTS idx_log_id;
ALTER TABLE api_logs
    DROP COLUMN IF EXISTS code_function,
    DROP COLUMN IF EXISTS code_line,
    DROP COLUMN IF EXISTS code_file,
    DROP COLUMN IF EXISTS attr_number,
    DROP COLUMN IF EXISTS request_span_id,
    DROP COLUMN IF EXISTS origin,
    DROP COLUMN IF EXISTS message_template,
    DROP COLUMN IF EXISTS severity_number,
    DROP COLUMN IF EXISTS log_id;
