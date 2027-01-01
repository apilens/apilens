-- Ingest outcomes: what the edge did with every record it was sent, per
-- project, app, minute, signal, outcome and reason. It is the durable record
-- behind the Valkey usage counters (internal/ingest/usage.go), which stay the
-- fast path for the usage page and quotas but expire after 31 days and vanish
-- when Valkey is absent.
--
--   category  the signal: requests, logs, spans, deploys, rum_events,
--             rum_replay_segments
--   outcome   accepted, filtered, rate_limited, invalid, rejected (an app or
--             environment the catalog refused) or storage_unavailable
--             (answered 503; the SDK retries, so a record can count here and
--             later as accepted); limited counts accepted records stored
--             as base records only (spike protection), so they are in
--             accepted too
--   reason    the detail: the quota limit, the inbound filter, the catalog
--             reason; '' for accepted
--   quantity  records
--   bytes     decompressed body bytes admitted, on the project-level row of a
--             call (app_id is the nil UUID there, quantity 0)
--
-- The edge sums outcomes in memory and writes them through the sink every few
-- seconds, so one key gets several rows per minute until SummingMergeTree
-- folds them: read with sum().
--
-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS ingest_outcomes
(
    project_id UUID,
    app_id     UUID,
    bucket     DateTime('UTC'),
    category   LowCardinality(String),
    outcome    LowCardinality(String),
    reason     LowCardinality(String),
    quantity   UInt64,
    bytes      UInt64
)
ENGINE = SummingMergeTree((quantity, bytes))
PARTITION BY toYYYYMM(bucket)
ORDER BY (project_id, bucket, category, outcome, reason, app_id)
TTL bucket + INTERVAL 400 DAY
SETTINGS ttl_only_drop_parts = 1;

-- +goose Down
DROP TABLE IF EXISTS ingest_outcomes;
