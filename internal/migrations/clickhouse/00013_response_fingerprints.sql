-- Error-response Fingerprints (ADR 0017, Incidents ticket 13): every response
-- with status 400 and above is fingerprinted at ingest by its status and its
-- normalised message (internal/fingerprint), so Issues of faults that raise no
-- exception count from the same error rollups as exceptions, with source
-- 'response'. Rows written before this keep fingerprint_version 0 until the
-- issues backfill stamps them.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_requests
    ADD COLUMN IF NOT EXISTS fingerprint         String DEFAULT '',
    ADD COLUMN IF NOT EXISTS fingerprint_version UInt8  DEFAULT 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_errors_1m_responses_mv TO api_errors_1m AS
SELECT
    project_id,
    app_id,
    environment,
    toStartOfMinute(timestamp) AS bucket,
    'response' AS source,
    fingerprint,
    fingerprint_version,
    path,
    method,
    status_code,
    count() AS occurrences,
    uniqState(consumer_id) AS consumers
FROM api_requests
WHERE fingerprint != ''
GROUP BY project_id, app_id, environment, bucket, source, fingerprint, fingerprint_version, path, method, status_code;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_errors_1h_responses_mv TO api_errors_1h AS
SELECT
    project_id,
    app_id,
    environment,
    toStartOfHour(timestamp) AS bucket,
    'response' AS source,
    fingerprint,
    fingerprint_version,
    path,
    method,
    status_code,
    count() AS occurrences,
    uniqState(consumer_id) AS consumers
FROM api_requests
WHERE fingerprint != ''
GROUP BY project_id, app_id, environment, bucket, source, fingerprint, fingerprint_version, path, method, status_code;

-- +goose Down
DROP VIEW IF EXISTS api_errors_1h_responses_mv;
DROP VIEW IF EXISTS api_errors_1m_responses_mv;
ALTER TABLE api_requests
    DROP COLUMN IF EXISTS fingerprint_version,
    DROP COLUMN IF EXISTS fingerprint;
