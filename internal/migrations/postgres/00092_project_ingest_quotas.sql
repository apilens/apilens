-- Per-project ingest quotas: abuse limits a project may set instead of the
-- install-wide ingest.quota.* defaults. The ingest edge reads them with the
-- API key (GetActiveAPIKeyByHash), so they ride the key cache.
--
--   quota_records_per_minute  records (requests, logs, spans, deploys) per minute
--   quota_bytes_per_day       decompressed ingest body bytes per day
--
-- NULL uses the install default; 0 means unlimited for the project.

-- +goose Up
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS quota_records_per_minute integer CHECK (quota_records_per_minute >= 0),
    ADD COLUMN IF NOT EXISTS quota_bytes_per_day      bigint  CHECK (quota_bytes_per_day >= 0);

-- +goose Down
ALTER TABLE projects
    DROP COLUMN IF EXISTS quota_bytes_per_day,
    DROP COLUMN IF EXISTS quota_records_per_minute;
