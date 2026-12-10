-- Issue triage (Incidents ticket 12): who resolved or ignored an Issue.
-- resolved_by / ignored_by are the user who acted (NULL once that user is
-- deleted); resolved_by_system marks the 14-day auto-resolve, which has no
-- user. The timestamps (resolved_at, ignored_at) and the Regression flag
-- (regressed, regressed_at) already live on issues.

-- +goose Up
ALTER TABLE issues
    ADD COLUMN IF NOT EXISTS resolved_by        uuid REFERENCES users (id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS resolved_by_system boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS ignored_by         uuid REFERENCES users (id) ON DELETE SET NULL;

-- +goose Down
ALTER TABLE issues
    DROP COLUMN IF EXISTS ignored_by,
    DROP COLUMN IF EXISTS resolved_by_system,
    DROP COLUMN IF EXISTS resolved_by;
