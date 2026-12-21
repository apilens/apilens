-- Incident list facts: the Impact summary an Incident caches also holds how
-- many requests failed and how the failures spread over its window, so the
-- Incidents list reads no ClickHouse. NULL until the summary is computed.

-- +goose Up
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS failures bigint;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS failure_trend bigint[];

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS failure_trend;
ALTER TABLE incidents DROP COLUMN IF EXISTS failures;
