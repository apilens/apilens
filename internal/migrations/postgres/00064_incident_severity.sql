-- Severity follows Impact: severity_notified_at is when the last "Severity
-- raised" notification of an Incident went out, so at most one goes out every
-- 15 minutes. severity_overridden (00054) stops automatic changes once a
-- person has set the Severity.

-- +goose Up
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS severity_notified_at timestamptz;

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS severity_notified_at;
