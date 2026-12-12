-- Parsed stack frames of an exception log (ADR 0021, Incidents v2 ticket 03):
-- the JSON of internal/stacktrace's Stack, written at ingest beside the raw
-- stack text in payload. Empty for logs without a stack of a known runtime
-- (Python, Node, JVM) and for rows written before this. Rows are never
-- rewritten: a log keeps the frames it arrived with.

-- ClickHouse DDL is not transactional; every statement is idempotent instead.
-- +goose NO TRANSACTION

-- +goose Up
ALTER TABLE api_logs
    ADD COLUMN IF NOT EXISTS frames String DEFAULT '' CODEC(ZSTD(3));

-- +goose Down
ALTER TABLE api_logs
    DROP COLUMN IF EXISTS frames;
