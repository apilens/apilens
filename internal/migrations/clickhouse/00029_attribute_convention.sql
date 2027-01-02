-- One attribute convention on every signal table, so a query reads
-- attributes the same way whatever it reads (ADR 0027 datasets):
--
--   attributes   Map(LowCardinality(String), String)   every attribute, as text
--   attr_number  Map(LowCardinality(String), Float64)  the attributes whose
--                value is a number, for > < and averages; they stay in
--                attributes as text as well (the api_logs rule of 00025)
--
-- with the key and value bloom-filter indexes api_logs has (00025), so a
-- condition on attributes['k'] skips granules without the key.
--
-- api_logs already follows it. api_requests and rum_events had
-- Map(String, String) keys: the key type becomes LowCardinality(String)
-- (a mutation rewrites the column; readers scan it into the same Go map).
-- api_requests, api_spans and rum_events gain attr_number; rows stored
-- before this migration have an empty one.
--
-- No materialized view reads these columns except api_log_fields_mv
-- (api_logs, unchanged).

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_requests MODIFY COLUMN attributes Map(LowCardinality(String), String) CODEC(ZSTD(3));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS attr_number Map(LowCardinality(String), Float64) CODEC(ZSTD(3)) AFTER attributes;
ALTER TABLE api_requests ADD INDEX IF NOT EXISTS idx_attr_keys mapKeys(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_requests ADD INDEX IF NOT EXISTS idx_attr_values mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;

ALTER TABLE api_spans ADD COLUMN IF NOT EXISTS attr_number Map(LowCardinality(String), Float64) CODEC(ZSTD(3)) AFTER attributes;
ALTER TABLE api_spans ADD INDEX IF NOT EXISTS idx_attr_keys mapKeys(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_spans ADD INDEX IF NOT EXISTS idx_attr_values mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;

ALTER TABLE rum_events MODIFY COLUMN attributes Map(LowCardinality(String), String) CODEC(ZSTD(3));
ALTER TABLE rum_events ADD COLUMN IF NOT EXISTS attr_number Map(LowCardinality(String), Float64) CODEC(ZSTD(3)) AFTER attributes;
ALTER TABLE rum_events ADD INDEX IF NOT EXISTS idx_attr_keys mapKeys(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE rum_events ADD INDEX IF NOT EXISTS idx_attr_values mapValues(attributes) TYPE bloom_filter(0.01) GRANULARITY 4;

-- +goose Down
ALTER TABLE rum_events DROP INDEX IF EXISTS idx_attr_values;
ALTER TABLE rum_events DROP INDEX IF EXISTS idx_attr_keys;
ALTER TABLE rum_events DROP COLUMN IF EXISTS attr_number;
ALTER TABLE rum_events MODIFY COLUMN attributes Map(String, String);

ALTER TABLE api_spans DROP INDEX IF EXISTS idx_attr_values;
ALTER TABLE api_spans DROP INDEX IF EXISTS idx_attr_keys;
ALTER TABLE api_spans DROP COLUMN IF EXISTS attr_number;

ALTER TABLE api_requests DROP INDEX IF EXISTS idx_attr_values;
ALTER TABLE api_requests DROP INDEX IF EXISTS idx_attr_keys;
ALTER TABLE api_requests DROP COLUMN IF EXISTS attr_number;
ALTER TABLE api_requests MODIFY COLUMN attributes Map(String, String) CODEC(ZSTD(3));
