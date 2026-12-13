-- A request's dependency summary and its rollups (ADR 0012): the exact
-- numbers behind "where does this endpoint spend its time". Spans are
-- sampled, so they cannot answer that; the SDK instead counts every database
-- and outbound HTTP call a request makes, grouped by dependency, and sends
-- the groups on the request record, which is never sampled.
--
-- The summary is stored on the request row as parallel arrays, one element
-- per group (at most 50, see internal/ingest/deps.go):
--   dep_kinds       'db', 'http', 'cache', 'queue' or 'other';
--   dep_systems     'postgresql', 'redis', 'http', ...;
--   dep_targets     the database name or the remote host;
--   dep_operations  SELECT, INSERT, GET, POST, ...;
--   dep_calls       calls the request made to the group;
--   dep_total_ms    their summed duration;
--   dep_max_ms      the slowest one;
--   dep_errors      calls that failed.
-- On the request row they are written in the same insert as the request, so
-- a request and its dependency time can never disagree.
--
-- api_deps_1m and api_deps_1h unfold the arrays per endpoint and dependency:
--   requests    requests that called the dependency at least once;
--   calls, errors, total_ms, max_ms  summed over those requests;
--   request_ms  the distribution of the time one request spent in the
--               dependency (its total), for a p95 of "DB time per request".
-- LLM calls are not here: their time and cost are in api_llm_* (ADR 0011).

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_kinds Array(LowCardinality(String));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_systems Array(LowCardinality(String));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_targets Array(String);
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_operations Array(LowCardinality(String));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_calls Array(UInt32);
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_total_ms Array(Float64);
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_max_ms Array(Float64);
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS dep_errors Array(UInt32);

CREATE TABLE IF NOT EXISTS api_deps_1m
(
    project_id   UUID,
    app_id       UUID,
    environment  LowCardinality(String),
    bucket       DateTime('UTC'),
    method       LowCardinality(String),
    path         String,
    kind         LowCardinality(String),
    system       LowCardinality(String),
    target       String,
    operation    LowCardinality(String),
    requests     SimpleAggregateFunction(sum, UInt64),
    calls        SimpleAggregateFunction(sum, UInt64),
    errors       SimpleAggregateFunction(sum, UInt64),
    total_ms     SimpleAggregateFunction(sum, Float64),
    max_ms       SimpleAggregateFunction(max, Float64),
    request_ms   AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), Float64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, app_id, environment, bucket, path, method, kind, system, target, operation)
TTL bucket + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_deps_1m_mv TO api_deps_1m AS
SELECT
    project_id, app_id, environment,
    toStartOfMinute(timestamp) AS bucket,
    method, path,
    dep_kind AS kind, dep_system AS system, dep_target AS target, dep_operation AS operation,
    count() AS requests,
    sum(dep_n) AS calls,
    sum(dep_err) AS errors,
    sum(dep_ms) AS total_ms,
    max(dep_top) AS max_ms,
    quantilesTDigestState(0.5, 0.95, 0.99)(dep_ms) AS request_ms
FROM api_requests
ARRAY JOIN dep_kinds AS dep_kind, dep_systems AS dep_system, dep_targets AS dep_target,
           dep_operations AS dep_operation, dep_calls AS dep_n, dep_total_ms AS dep_ms,
           dep_max_ms AS dep_top, dep_errors AS dep_err
GROUP BY project_id, app_id, environment, bucket, method, path, kind, system, target, operation;

CREATE TABLE IF NOT EXISTS api_deps_1h
(
    project_id   UUID,
    app_id       UUID,
    environment  LowCardinality(String),
    bucket       DateTime('UTC'),
    method       LowCardinality(String),
    path         String,
    kind         LowCardinality(String),
    system       LowCardinality(String),
    target       String,
    operation    LowCardinality(String),
    requests     SimpleAggregateFunction(sum, UInt64),
    calls        SimpleAggregateFunction(sum, UInt64),
    errors       SimpleAggregateFunction(sum, UInt64),
    total_ms     SimpleAggregateFunction(sum, Float64),
    max_ms       SimpleAggregateFunction(max, Float64),
    request_ms   AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), Float64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY (project_id, app_id, environment, bucket, path, method, kind, system, target, operation)
TTL bucket + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_deps_1h_mv TO api_deps_1h AS
SELECT
    project_id, app_id, environment,
    toStartOfHour(timestamp) AS bucket,
    method, path,
    dep_kind AS kind, dep_system AS system, dep_target AS target, dep_operation AS operation,
    count() AS requests,
    sum(dep_n) AS calls,
    sum(dep_err) AS errors,
    sum(dep_ms) AS total_ms,
    max(dep_top) AS max_ms,
    quantilesTDigestState(0.5, 0.95, 0.99)(dep_ms) AS request_ms
FROM api_requests
ARRAY JOIN dep_kinds AS dep_kind, dep_systems AS dep_system, dep_targets AS dep_target,
           dep_operations AS dep_operation, dep_calls AS dep_n, dep_total_ms AS dep_ms,
           dep_max_ms AS dep_top, dep_errors AS dep_err
GROUP BY project_id, app_id, environment, bucket, method, path, kind, system, target, operation;

-- +goose Down
DROP VIEW IF EXISTS api_deps_1h_mv;
DROP TABLE IF EXISTS api_deps_1h;
DROP VIEW IF EXISTS api_deps_1m_mv;
DROP TABLE IF EXISTS api_deps_1m;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_errors;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_max_ms;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_total_ms;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_calls;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_operations;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_targets;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_systems;
ALTER TABLE api_requests DROP COLUMN IF EXISTS dep_kinds;
