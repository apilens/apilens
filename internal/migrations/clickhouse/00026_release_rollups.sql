-- Release rollups (ADR 0026). Health is measured on requests: every request
-- row already carries its release, status and latency, so a release's
-- traffic, 4xx and 5xx rates, p95 and consumers come from one per-minute
-- rollup instead of rescanning api_requests.
--
-- api_releases_1m, per (project, app, environment, release, minute):
--
--   requests        requests served
--   client_errors   requests answered 4xx
--   server_errors   requests answered 5xx
--   exceptions      exception events raised while serving a request (exception
--                   logs with an endpoint, from api_logs)
--   exception_requests_non_5xx
--                   the distinct requests (by trace id) that raised an
--                   exception yet were answered below 500. A release's
--                   error-free rate is
--                   (requests - server_errors - uniqMerge(this)) / requests:
--                   no 5xx and no unhandled exception. A 5xx without an
--                   exception counts against health.
--   latency         the same quantilesTDigest state as api_requests_1m, so
--                   the query role's shared quantile merge reads it
--   consumers       distinct consumer ids ('' being Anonymous traffic)
--
-- Request rows fill the request columns and log rows the exception columns;
-- AggregatingMergeTree folds both into one row per key.
--
-- api_release_errors_1m counts the occurrences of each Fingerprint per
-- release, filled from the same sources as api_errors_1m (exception logs and
-- error responses; performance findings carry no release). It gives an Issue
-- its first and last release and a release its new Issues.
--
-- Both keep 90 days, as long as the raw requests by default: a release lives
-- longer than the 30 days of the per-minute traffic rollups.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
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

-- +goose Down
DROP VIEW IF EXISTS api_release_errors_1m_responses_mv;
DROP VIEW IF EXISTS api_release_errors_1m_mv;
DROP TABLE IF EXISTS api_release_errors_1m;
DROP VIEW IF EXISTS api_releases_1m_exceptions_mv;
DROP VIEW IF EXISTS api_releases_1m_mv;
DROP TABLE IF EXISTS api_releases_1m;
