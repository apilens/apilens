-- The Releases feature (ADR 0026) is removed, to be designed again from
-- scratch. This drops the per-release rollups migration 00026 added:
-- api_releases_1m and api_release_errors_1m and the views that fill them.
-- The release column of the raw rows stays. Views go before the tables they
-- write to.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
DROP VIEW IF EXISTS api_release_errors_1m_responses_mv;
DROP VIEW IF EXISTS api_release_errors_1m_mv;
DROP TABLE IF EXISTS api_release_errors_1m;
DROP VIEW IF EXISTS api_releases_1m_exceptions_mv;
DROP VIEW IF EXISTS api_releases_1m_mv;
DROP TABLE IF EXISTS api_releases_1m;

-- +goose Down
-- The schema of migration 00026 comes back empty (the dropped rollups cannot
-- be refilled), so its own Down section still runs on a further rollback.
CREATE TABLE IF NOT EXISTS api_releases_1m
(
    project_id                 UUID,
    app_id                     UUID,
    environment                LowCardinality(String),
    release                    LowCardinality(String),
    bucket                     DateTime('UTC'),
    requests                   SimpleAggregateFunction(sum, UInt64),
    client_errors              SimpleAggregateFunction(sum, UInt64),
    server_errors              SimpleAggregateFunction(sum, UInt64),
    exceptions                 SimpleAggregateFunction(sum, UInt64),
    exception_requests_non_5xx AggregateFunction(uniq, String),
    latency                    AggregateFunction(quantilesTDigest(0.5, 0.75, 0.9, 0.95, 0.99), Float64),
    consumers                  AggregateFunction(uniq, String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, app_id, environment, release, bucket)
TTL bucket + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_releases_1m_mv TO api_releases_1m AS
SELECT
    project_id,
    app_id,
    environment,
    release,
    toStartOfMinute(timestamp) AS bucket,
    count() AS requests,
    countIf(status_code >= 400 AND status_code < 500) AS client_errors,
    countIf(status_code >= 500) AS server_errors,
    quantilesTDigestState(0.5, 0.75, 0.9, 0.95, 0.99)(response_time_ms) AS latency,
    uniqState(consumer_id) AS consumers
FROM api_requests
GROUP BY project_id, app_id, environment, release, bucket;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_releases_1m_exceptions_mv TO api_releases_1m AS
SELECT
    project_id,
    app_id,
    environment,
    release,
    toStartOfMinute(timestamp) AS bucket,
    count() AS exceptions,
    uniqStateIf(if(trace_id != '', trace_id, toString(log_id)), status_code < 500) AS exception_requests_non_5xx
FROM api_logs
WHERE fingerprint != '' AND endpoint_path != ''
GROUP BY project_id, app_id, environment, release, bucket;

CREATE TABLE IF NOT EXISTS api_release_errors_1m
(
    project_id          UUID,
    app_id              UUID,
    environment         LowCardinality(String),
    release             LowCardinality(String),
    bucket              DateTime('UTC'),
    source              LowCardinality(String),
    fingerprint_version UInt8,
    fingerprint         String,
    status_code         UInt16,
    occurrences         SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, app_id, environment, release, bucket, source, fingerprint_version, fingerprint, status_code)
TTL bucket + INTERVAL 90 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_release_errors_1m_mv TO api_release_errors_1m AS
SELECT
    project_id,
    app_id,
    environment,
    release,
    toStartOfMinute(timestamp) AS bucket,
    'exception' AS source,
    fingerprint_version,
    fingerprint,
    status_code,
    count() AS occurrences
FROM api_logs
WHERE fingerprint != ''
GROUP BY project_id, app_id, environment, release, bucket, source, fingerprint_version, fingerprint, status_code;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_release_errors_1m_responses_mv TO api_release_errors_1m AS
SELECT
    project_id,
    app_id,
    environment,
    release,
    toStartOfMinute(timestamp) AS bucket,
    'response' AS source,
    fingerprint_version,
    fingerprint,
    status_code,
    count() AS occurrences
FROM api_requests
WHERE fingerprint != ''
GROUP BY project_id, app_id, environment, release, bucket, source, fingerprint_version, fingerprint, status_code;

