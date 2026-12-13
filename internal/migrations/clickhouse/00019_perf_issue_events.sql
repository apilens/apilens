-- Performance issue events (ADR 0018). The perfissues.scan job reads the
-- stored spans of each trace once it has settled and runs three detectors
-- over them: n_plus_one_query, slow_query and repeated_http_call. One row
-- here is one finding: a detector, a trace, a parent span and a group of
-- calls under it.
--
--   timestamp      start of the offender span (so a finding ages with its trace)
--   detected_at    when the job stored the finding; the Issue upkeep reads new
--                  findings by it, because timestamp is already in the past
--   span_id        the offender: the slow span, or the first call of the group
--   calls / total_ms / max_ms   the group's size
--   subject        the normalised statement, or the method and URL shape
--
-- A finding is a fact about a stored trace, not an estimate of traffic: it
-- carries no sampling weight and is counted once.
--
-- Findings are counted with exceptions and error responses in api_errors_1m
-- and api_errors_1h under source 'performance', bucketed by the offender
-- span's time, so the Issue list, counts and series read one rollup.
--
-- The job never inserts a finding twice: before a batch it reads the findings
-- already stored for the batch's traces and leaves those out. The rollups
-- therefore never double count a trace that is scanned again.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_perf_issue_events
(
    project_id          UUID,
    app_id              UUID,
    environment         LowCardinality(String),
    timestamp           DateTime64(6, 'UTC'),
    detected_at         DateTime64(3, 'UTC'),
    detector            LowCardinality(String),
    fingerprint_version UInt8,
    fingerprint         String,
    trace_id            String,
    parent_span_id      String,
    span_id             String,
    root_method         LowCardinality(String),
    root_path           String,
    consumer_id         String,
    calls               UInt32,
    total_ms            Float64,
    max_ms              Float64,
    dep_system          LowCardinality(String),
    dep_target          String,
    subject             String,
    INDEX idx_trace trace_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_detected detected_at TYPE minmax GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toDate(timestamp)
ORDER BY (project_id, fingerprint, timestamp, trace_id)
TTL toDateTime(timestamp) + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_errors_1m_perf_mv TO api_errors_1m AS
SELECT
    project_id,
    app_id,
    environment,
    toStartOfMinute(timestamp) AS bucket,
    'performance' AS source,
    fingerprint,
    fingerprint_version,
    root_path AS path,
    root_method AS method,
    toUInt16(0) AS status_code,
    count() AS occurrences,
    uniqState(consumer_id) AS consumers
FROM api_perf_issue_events
GROUP BY project_id, app_id, environment, bucket, source, fingerprint, fingerprint_version, path, method, status_code;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_errors_1h_perf_mv TO api_errors_1h AS
SELECT
    project_id,
    app_id,
    environment,
    toStartOfHour(timestamp) AS bucket,
    'performance' AS source,
    fingerprint,
    fingerprint_version,
    root_path AS path,
    root_method AS method,
    toUInt16(0) AS status_code,
    count() AS occurrences,
    uniqState(consumer_id) AS consumers
FROM api_perf_issue_events
GROUP BY project_id, app_id, environment, bucket, source, fingerprint, fingerprint_version, path, method, status_code;

-- +goose Down
DROP VIEW IF EXISTS api_errors_1h_perf_mv;
DROP VIEW IF EXISTS api_errors_1m_perf_mv;
DROP TABLE IF EXISTS api_perf_issue_events;
