-- Searchable request fields: what ingest extracts from each request's URL
-- query string (query.<name>) and its JSON or form bodies (body.<path> for
-- the request, response.<path> for the response), after redaction:
--   field_keys / field_values  every extracted field and its value, as text;
--   field_pairs                 "<key>=<value>", for exact matches;
--   number_keys / number_values the fields whose value is a number.
-- Bloom filters on the pairs and keys make `body.customer.id = 42` an index
-- lookup instead of a scan of the bodies. The fields share the bodies period
-- (retention.bodies, a column TTL set by `apilens migrate`).
--
-- api_request_fields is the field catalog the filter bar suggests from: per
-- project, endpoint and day, each field seen, how often, how often with a
-- number, and when last.
--
-- Also a bloom filter on ip_address, so an exact client IP is an index lookup.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS field_keys Array(String) CODEC(ZSTD(3));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS field_values Array(String) CODEC(ZSTD(3));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS field_pairs Array(String) CODEC(ZSTD(3));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS number_keys Array(String) CODEC(ZSTD(3));
ALTER TABLE api_requests ADD COLUMN IF NOT EXISTS number_values Array(Float64) CODEC(ZSTD(3));

ALTER TABLE api_requests ADD INDEX IF NOT EXISTS idx_field_pairs field_pairs TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_requests ADD INDEX IF NOT EXISTS idx_field_keys field_keys TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_requests ADD INDEX IF NOT EXISTS idx_number_keys number_keys TYPE bloom_filter(0.01) GRANULARITY 4;
ALTER TABLE api_requests ADD INDEX IF NOT EXISTS idx_ip_address ip_address TYPE bloom_filter(0.01) GRANULARITY 4;

CREATE TABLE IF NOT EXISTS api_request_fields
(
    project_id    UUID,
    method        LowCardinality(String),
    path          String,
    field         String,
    day           Date,
    seen          SimpleAggregateFunction(sum, UInt64),
    numeric_seen  SimpleAggregateFunction(sum, UInt64),
    last_seen     SimpleAggregateFunction(max, DateTime64(3, 'UTC'))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(day)
ORDER BY (project_id, method, path, field, day)
TTL day + INTERVAL 30 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS api_request_fields_mv TO api_request_fields AS
SELECT
    project_id,
    method,
    path,
    f AS field,
    toDate(timestamp) AS day,
    count() AS seen,
    countIf(has(number_keys, f)) AS numeric_seen,
    max(timestamp) AS last_seen
FROM api_requests
ARRAY JOIN arrayDistinct(field_keys) AS f
GROUP BY project_id, method, path, field, day;

-- +goose Down
DROP VIEW IF EXISTS api_request_fields_mv;
DROP TABLE IF EXISTS api_request_fields;
ALTER TABLE api_requests DROP INDEX IF EXISTS idx_ip_address;
ALTER TABLE api_requests DROP INDEX IF EXISTS idx_number_keys;
ALTER TABLE api_requests DROP INDEX IF EXISTS idx_field_keys;
ALTER TABLE api_requests DROP INDEX IF EXISTS idx_field_pairs;
ALTER TABLE api_requests DROP COLUMN IF EXISTS number_values;
ALTER TABLE api_requests DROP COLUMN IF EXISTS number_keys;
ALTER TABLE api_requests DROP COLUMN IF EXISTS field_pairs;
ALTER TABLE api_requests DROP COLUMN IF EXISTS field_values;
ALTER TABLE api_requests DROP COLUMN IF EXISTS field_keys;
