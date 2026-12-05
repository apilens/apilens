-- Exception Fingerprints (ADR 0017, Incidents ticket 11): every exception log
-- is fingerprinted at ingest (internal/fingerprint), so Issues and their
-- counts never re-hash raw logs. Rows written before this keep
-- fingerprint_version 0 until the issues backfill stamps them.
--
-- api_errors_1m / api_errors_1h roll the fingerprinted rows up per app,
-- environment and Fingerprint (occurrences and distinct consumers, '' being
-- Anonymous traffic as one value). Materialized views fire only on insert, so
-- the backfill seeds the rollups for the rows it stamps. Like api_requests_1m
-- and _1h they keep 30 and 400 days.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_logs
    ADD COLUMN IF NOT EXISTS fingerprint         String DEFAULT '',
    ADD COLUMN IF NOT EXISTS fingerprint_version UInt8  DEFAULT 0;

CREATE TABLE IF NOT EXISTS api_errors_1m
(
    project_id          UUID,
    app_id              UUID,
    environment         LowCardinality(String),
    bucket              DateTime('UTC'),
    source              LowCardinality(String),
    fingerprint         String,
    fingerprint_version UInt8,
    path                String,
    method              LowCardinality(String),
    status_code         UInt16,
    occurrences         SimpleAggregateFunction(sum, UInt64),
    consumers           AggregateFunction(uniq, String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, app_id, environment, bucket, source, fingerprint_version, fingerprint, path, method, status_code)
TTL bucket + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_errors_1m_mv TO api_errors_1m AS
SELECT
    project_id,
    app_id,
    environment,
    toStartOfMinute(timestamp) AS bucket,
    'exception' AS source,
    fingerprint,
    fingerprint_version,
    endpoint_path AS path,
    endpoint_method AS method,
    status_code,
    count() AS occurrences,
    uniqState(consumer_id) AS consumers
FROM api_logs
WHERE fingerprint != ''
GROUP BY project_id, app_id, environment, bucket, source, fingerprint, fingerprint_version, path, method, status_code;

CREATE TABLE IF NOT EXISTS api_errors_1h
(
    project_id          UUID,
    app_id              UUID,
    environment         LowCardinality(String),
    bucket              DateTime('UTC'),
    source              LowCardinality(String),
    fingerprint         String,
    fingerprint_version UInt8,
    path                String,
    method              LowCardinality(String),
    status_code         UInt16,
    occurrences         SimpleAggregateFunction(sum, UInt64),
    consumers           AggregateFunction(uniq, String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY (project_id, app_id, environment, bucket, source, fingerprint_version, fingerprint, path, method, status_code)
TTL bucket + INTERVAL 400 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_errors_1h_mv TO api_errors_1h AS
SELECT
    project_id,
    app_id,
    environment,
    toStartOfHour(timestamp) AS bucket,
    'exception' AS source,
    fingerprint,
    fingerprint_version,
    endpoint_path AS path,
    endpoint_method AS method,
    status_code,
    count() AS occurrences,
    uniqState(consumer_id) AS consumers
FROM api_logs
WHERE fingerprint != ''
GROUP BY project_id, app_id, environment, bucket, source, fingerprint, fingerprint_version, path, method, status_code;

-- +goose Down
DROP VIEW IF EXISTS api_errors_1h_mv;
DROP TABLE IF EXISTS api_errors_1h;
DROP VIEW IF EXISTS api_errors_1m_mv;
DROP TABLE IF EXISTS api_errors_1m;
ALTER TABLE api_logs
    DROP COLUMN IF EXISTS fingerprint_version,
    DROP COLUMN IF EXISTS fingerprint;
