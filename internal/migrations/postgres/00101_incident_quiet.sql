-- Mute until it gets worse (Incidents v2): a person quiets an unresolved
-- Incident's notifications until its Severity next rises (or they unmute it).
-- quiet is not muted: muted means a Mute rule covered the Incident's Alert
-- when it opened. Reopening an Incident clears quiet.

-- +goose Up
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS quiet boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS quiet;
