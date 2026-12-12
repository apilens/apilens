-- Source maps uploaded by Debug ID (ADR 0021, Incidents v2 ticket 22): the map
-- JSON, compressed, keyed by project and Debug ID. Frames that carry a Debug ID
-- are mapped when an Issue's stack is read; stored frames are never rewritten.
-- Kept as long as logs: `apilens migrate` sets the TTL with the logs period.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
CREATE TABLE IF NOT EXISTS api_source_maps
(
    project_id  UUID,
    debug_id    String,
    timestamp   DateTime64(3, 'UTC'),
    source_map  String CODEC(ZSTD(3))
)
ENGINE = ReplacingMergeTree(timestamp)
ORDER BY (project_id, debug_id)
TTL toDateTime(timestamp) + INTERVAL 90 DAY;

-- +goose Down
DROP TABLE IF EXISTS api_source_maps;
