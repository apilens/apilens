-- Issue first-seen and regressed-in Releases (Incidents v2, ticket 04).
-- first_seen_release is the Release of the Issue's first occurrence;
-- regressed_in_release is the Release of the first occurrence after the
-- Issue was resolved, cleared together with the Regression flag. NULL when
-- the occurrence reported no Release.

-- +goose Up
ALTER TABLE issues
    ADD COLUMN IF NOT EXISTS first_seen_release   text,
    ADD COLUMN IF NOT EXISTS regressed_in_release text;

-- +goose Down
ALTER TABLE issues
    DROP COLUMN IF EXISTS regressed_in_release,
    DROP COLUMN IF EXISTS first_seen_release;
