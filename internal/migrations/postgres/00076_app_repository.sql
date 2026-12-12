-- Source links (Incidents v2, ticket 09). An app links its stack frames to
-- its own repository, falling back to projects.repository_url, and maps the
-- paths its stacks print to paths in that repository.
--
--   apps.repository_url        the app's own repository; NULL inherits the project's
--   apps.path_from / path_to   the stack-path prefix and the repository-path
--                              prefix replacing it; both empty by default
--   issues.stack_commit        the commit of the occurrence stack_frames came from

-- +goose Up
ALTER TABLE apps
    ADD COLUMN IF NOT EXISTS repository_url text CHECK (char_length(repository_url) BETWEEN 1 AND 2048),
    ADD COLUMN IF NOT EXISTS path_from text NOT NULL DEFAULT '' CHECK (char_length(path_from) <= 256),
    ADD COLUMN IF NOT EXISTS path_to text NOT NULL DEFAULT '' CHECK (char_length(path_to) <= 256);
ALTER TABLE issues ADD COLUMN IF NOT EXISTS stack_commit text NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE issues DROP COLUMN IF EXISTS stack_commit;
ALTER TABLE apps DROP COLUMN IF EXISTS path_to, DROP COLUMN IF EXISTS path_from, DROP COLUMN IF EXISTS repository_url;
