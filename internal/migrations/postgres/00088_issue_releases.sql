-- Issues know releases (ADR 0026). Releases are (project, app, version) and
-- an Issue is one app's, so the release columns hold versions of the Issue's
-- own app; the release row is found by (project_id, app_id, version).
--
--   first_release         the release of the Issue's first occurrence that
--                         named one; null when its first occurrences named
--                         none (data from before releases, or no release set)
--   last_release          the latest release, in the project's release
--                         ordering, the Issue occurred in
--   resolution            how the Issue was resolved:
--                           none          not resolved (or resolved before
--                                         this column existed: treated as now)
--                           now           any later occurrence regresses it
--                                         (also the 14-day auto-resolve)
--                           next_release  occurrences in a release after
--                                         resolved_in_release regress it
--                           in_release    the same, with the release named
--                           in_commit     waits for a release whose commits
--                                         hold resolved_in_commit; once seen,
--                                         that release is resolved_in_release
--   resolved_in_release   see resolution; null for now and none, and for
--                         next_release when the app had no release yet (then
--                         any release regresses it)
--   resolved_in_commit    the commit sha (or its prefix) of in_commit
--   regressed_in_release  the release an occurrence that regressed the Issue
--                         came from; null for a regression without release
--
-- Every column is nullable or has a default, so existing rows need no
-- backfill: the upkeep job fills first and last release as it counts.

-- +goose Up
ALTER TABLE issues
    ADD COLUMN IF NOT EXISTS first_release        text CHECK (length(first_release) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS last_release         text CHECK (length(last_release) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS resolution           text NOT NULL DEFAULT 'none'
                                                  CHECK (resolution IN ('none', 'now', 'next_release', 'in_release', 'in_commit')),
    ADD COLUMN IF NOT EXISTS resolved_in_release  text CHECK (length(resolved_in_release) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS resolved_in_commit   text CHECK (length(resolved_in_commit) BETWEEN 4 AND 64),
    ADD COLUMN IF NOT EXISTS regressed_in_release text CHECK (length(regressed_in_release) BETWEEN 1 AND 128);

-- A release's Issues (GET /api/v1/releases/{id}/issues): new in, regressed
-- in and resolved in it.
CREATE INDEX IF NOT EXISTS issues_first_release ON issues (project_id, app_id, first_release) WHERE first_release IS NOT NULL;
CREATE INDEX IF NOT EXISTS issues_regressed_in_release ON issues (project_id, app_id, regressed_in_release) WHERE regressed_in_release IS NOT NULL;
CREATE INDEX IF NOT EXISTS issues_resolved_in_release ON issues (project_id, app_id, resolved_in_release) WHERE resolved_in_release IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS issues_resolved_in_release;
DROP INDEX IF EXISTS issues_regressed_in_release;
DROP INDEX IF EXISTS issues_first_release;
ALTER TABLE issues
    DROP COLUMN IF EXISTS regressed_in_release,
    DROP COLUMN IF EXISTS resolved_in_commit,
    DROP COLUMN IF EXISTS resolved_in_release,
    DROP COLUMN IF EXISTS resolution,
    DROP COLUMN IF EXISTS last_release,
    DROP COLUMN IF EXISTS first_release;
