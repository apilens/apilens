-- Commits and suspects (ADR 0026, lane F).
--
--   projects 1 ──< repository_connections.project_id   (cascade)
--   issues   1 ──1 issue_suspects.issue_id             (cascade)
--   issues   1 ──< issue_suspect_dismissals.issue_id   (cascade)
--   releases 1 ──< issue_suspects.release_id           (set null)
--   releases 1 ──1 release_commit_fetches.release_id   (cascade)
--
-- repository_connections is a GitHub App installation a project admin
-- connected. It is optional: without it a suspect commit is found from the
-- commits CI sent (release_commits). With it the server fills the commits of
-- a release CI did not send them for (GitHub compare, release_commit_fetches)
-- and blames the suspect line. owner/repo is the repository the project
-- reads: the project's repository link when it is on github.com, else the
-- first repository of the installation. One connection per project and
-- provider.
--
-- issue_suspects is the suspect commit of an Issue: the commit most likely to
-- have introduced it, worked out by the issues upkeep (internal/issues,
-- suspects.go) for new and regressed exception Issues, stored because the
-- work reads a sample stack trace from ClickHouse and, with GitHub, calls
-- GitHub; neither belongs on the read path. A row with sha null means "looked,
-- nothing found"; the upkeep looks again a few times while the Issue is
-- young, since commits can arrive after the first occurrence.
--
--   release_id / release_version  the release whose commits were searched
--                                 (the Issue's first release, or the release
--                                 it regressed in); the suspect may come from
--                                 one of the one or two releases before it
--   basis_release                 the version the search started from, so a
--                                 regression in another release searches again
--   path / line                   the file and line of the top in-app frame,
--                                 as the stack trace names them
--   commit_path                   the repository path the commit changed (or
--                                 blame read)
--   source                        release_commits: the newest commit of the
--                                 release that changed the frame's file;
--                                 blame: GitHub blame of the frame's line on
--                                 the release's head commit
--
-- issue_suspect_dismissals are the commits people said were "not the cause".
-- A dismissed commit is never the Issue's suspect again.

-- +goose Up
CREATE TABLE IF NOT EXISTS repository_connections (
    project_id      uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    provider        text        NOT NULL CHECK (provider IN ('github')),
    installation_id bigint      NOT NULL CHECK (installation_id > 0),
    owner           text        NOT NULL CHECK (length(owner) BETWEEN 1 AND 100),
    repo            text        NOT NULL CHECK (length(repo) BETWEEN 1 AND 100),
    connected_by    uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, provider)
);

CREATE TABLE IF NOT EXISTS issue_suspects (
    issue_id        uuid        PRIMARY KEY REFERENCES issues (id) ON DELETE CASCADE,
    project_id      uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    release_id      uuid        REFERENCES releases (id) ON DELETE SET NULL,
    release_version text        NOT NULL DEFAULT '',
    basis_release   text        NOT NULL DEFAULT '',
    sha             text        CHECK (length(sha) BETWEEN 4 AND 64),
    repository      text        NOT NULL DEFAULT '',
    author_name     text        NOT NULL DEFAULT '',
    author_email    text        NOT NULL DEFAULT '',
    message         text        NOT NULL DEFAULT '',
    committed_at    timestamptz,
    files_changed   integer     NOT NULL DEFAULT 0 CHECK (files_changed >= 0),
    path            text        NOT NULL DEFAULT '',
    line            integer     NOT NULL DEFAULT 0 CHECK (line >= 0),
    function        text        NOT NULL DEFAULT '',
    commit_path     text        NOT NULL DEFAULT '',
    source          text        CHECK (source IN ('release_commits', 'blame')),
    computed_at     timestamptz NOT NULL DEFAULT now(),
    CHECK ((sha IS NULL) = (source IS NULL))
);
-- A release's suspects (GET /api/v1/releases/{id}/suspects).
CREATE INDEX IF NOT EXISTS issue_suspects_release ON issue_suspects (release_id, sha) WHERE sha IS NOT NULL;

CREATE TABLE IF NOT EXISTS issue_suspect_dismissals (
    issue_id     uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    sha          text        NOT NULL CHECK (length(sha) BETWEEN 4 AND 64),
    dismissed_by uuid        REFERENCES users (id) ON DELETE SET NULL,
    dismissed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (issue_id, sha)
);

-- The GitHub compare of a release whose commits CI did not send: one row per
-- release tried. done is set once commits were stored (or GitHub answered the
-- range has none); a failure waits next_attempt_at (doubling backoff) and
-- the job gives up after a few attempts.
CREATE TABLE IF NOT EXISTS release_commit_fetches (
    release_id      uuid        PRIMARY KEY REFERENCES releases (id) ON DELETE CASCADE,
    attempts        integer     NOT NULL DEFAULT 0,
    done            boolean     NOT NULL DEFAULT false,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error      text        NOT NULL DEFAULT '',
    updated_at      timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE IF EXISTS release_commit_fetches;
DROP TABLE IF EXISTS issue_suspect_dismissals;
DROP TABLE IF EXISTS issue_suspects;
DROP TABLE IF EXISTS repository_connections;
