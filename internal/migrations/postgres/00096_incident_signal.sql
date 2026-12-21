-- What an Incident is about, so only related Alerts join it on recency: an
-- Alert joins an open Incident because it fired lately only when both are
-- about failures, or both about latency, or either is about neither
-- (traffic, resources), which can explain both. Same-cause and same-Issue
-- joins are unchanged. Set from the Alert that opened the Incident; '' for
-- Incidents opened before this column, which join as before.

-- +goose Up
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS signal text NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS signal;
