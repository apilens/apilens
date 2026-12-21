-- The cause key of every Alert an Incident has held, not only the one that
-- opened it. An Alert whose key an Incident has held joins it while open and
-- reopens it once resolved, so a flapping Incident whose Alerts return on
-- another endpoint first comes back as itself, quiet if a person quieted it,
-- instead of opening a new, unquieted Incident.

-- +goose Up
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS alert_keys text[] NOT NULL DEFAULT '{}';
UPDATE incidents SET alert_keys = ARRAY[cause_key] WHERE alert_keys = '{}';

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS alert_keys;
