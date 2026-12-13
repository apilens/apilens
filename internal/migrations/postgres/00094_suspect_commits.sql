-- Suspect commits (Incidents v2, ticket 19). A background job names the
-- commits of a Deploy that likely introduced an Issue's fault, and caches the
-- answer per (Issue, Deploy): an Incident reads its Cause's row for the
-- Suspect deploy, an Issue reads the row of the Deploy it first appeared or
-- regressed in.
--
--   suspect_commits.result          the last answer the job reached; kept when a
--                                   later attempt fails (rate limit, outage)
--   suspect_commits.next_attempt_at when the job works the row next; NULL once
--                                   the answer is final
--   suspect_commit_files            the files a commit changed. A commit never
--                                   changes, so a row is kept forever (until
--                                   the repository's connection is gone).

-- +goose Up
CREATE TABLE suspect_commits (
    issue_id        uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    deploy_id       bigint      NOT NULL REFERENCES deploys (id) ON DELETE CASCADE,
    result          jsonb,
    computed_at     timestamptz,
    attempted_at    timestamptz,
    next_attempt_at timestamptz,
    last_error      text        NOT NULL DEFAULT '',
    PRIMARY KEY (issue_id, deploy_id)
);
CREATE INDEX suspect_commits_due ON suspect_commits (next_attempt_at) WHERE next_attempt_at IS NOT NULL;

CREATE TABLE suspect_commit_files (
    repository text   NOT NULL,
    sha        text   NOT NULL,
    files      text[] NOT NULL,
    PRIMARY KEY (repository, sha)
);

-- +goose Down
DROP TABLE suspect_commit_files;
DROP TABLE suspect_commits;
