-- Releases (ADR 0026): a release is a version of one app of a project,
-- found in the data. The first request, log, span, heartbeat, RUM event or
-- deploy that names a version creates it (source 'sdk' or 'deploy'); a CI
-- step's POST /v1/releases (source 'api') only adds commits, a URL and exact
-- deploy times. Two apps can both ship 1.4.0: the key is (project, app,
-- version). app_id is null for a project-wide deploy (POST /v1/deploys
-- without app_id), and NULLS NOT DISTINCT keeps one such release per version.
--
--   projects 1 ──< releases.project_id                (cascade)
--   apps     1 ──< releases.app_id                    (cascade; null: project-wide)
--   releases 1 ──< release_environments.release_id    (cascade)
--   releases 1 ──< release_commits.release_id         (cascade)
--
-- release_environments is a release's life in one environment: when data
-- first and last named it there, the first deploy, and the adoption stage
-- the minute job (internal/releases, adoption.go) keeps:
--
--   low_adoption  serves under half of its app's requests in the environment
--                 over the last 15 minutes and runs on no majority of the
--                 live instances
--   adopted       serves at least half, or runs on most live instances
--                 (adopted_at is the first minute it did)
--   replaced      was adopted and now serves under 5% (replaced_at)
--
-- health and checked_at belong to the bad-release check (ADR 0026, lane D);
-- incident_id is the Incident that check opened. They are declared here so
-- the row has one shape; until that job runs health stays 'unknown'.
--
-- release_commits are the commits of a release, as a CI step sent them, in
-- the order sent (position 0 is the head). files is [{path, change}] with
-- change one of A, M, D, R.
--
-- projects.release_ordering decides which release is "previous" and "next":
-- 'time' (by first seen, the default) or 'semver' (by the parsed version;
-- a version that does not parse falls back to time order).
--
-- semver_major/minor/patch are null when the version does not parse as
-- semantic versioning (an optional leading v is accepted, as in v1.4.0).

-- +goose Up
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS release_ordering text NOT NULL DEFAULT 'time'
        CHECK (release_ordering IN ('time', 'semver'));

CREATE TABLE IF NOT EXISTS releases (
    id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id        uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    app_id            uuid        REFERENCES apps (id) ON DELETE CASCADE,
    version           text        NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
    semver_major      bigint,
    semver_minor      bigint,
    semver_patch      bigint,
    semver_prerelease text        NOT NULL DEFAULT '',
    semver_build      text        NOT NULL DEFAULT '',
    commit            text        NOT NULL DEFAULT '' CHECK (length(commit) <= 64),
    previous_commit   text        NOT NULL DEFAULT '' CHECK (length(previous_commit) <= 64),
    commit_count      integer     NOT NULL DEFAULT 0 CHECK (commit_count >= 0),
    url               text        NOT NULL DEFAULT '' CHECK (length(url) <= 2048),
    first_seen        timestamptz NOT NULL,
    last_seen         timestamptz NOT NULL,
    source            text        NOT NULL CHECK (source IN ('sdk', 'deploy', 'api')),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT releases_identity UNIQUE NULLS NOT DISTINCT (project_id, app_id, version)
);
-- The Releases list: newest first per project, and per app.
CREATE INDEX IF NOT EXISTS releases_project_first_seen ON releases (project_id, first_seen DESC, id);
CREATE INDEX IF NOT EXISTS releases_app_first_seen ON releases (app_id, first_seen DESC) WHERE app_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS release_environments (
    release_id      uuid        NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
    environment     text        NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
    first_seen      timestamptz NOT NULL,
    last_seen       timestamptz NOT NULL,
    first_deploy_at timestamptz,
    adopted_at      timestamptz,
    replaced_at     timestamptz,
    stage           text        NOT NULL DEFAULT 'low_adoption'
                                CHECK (stage IN ('low_adoption', 'adopted', 'replaced')),
    adoption        double precision NOT NULL DEFAULT 0 CHECK (adoption BETWEEN 0 AND 1),
    health          text        NOT NULL DEFAULT 'unknown'
                                CHECK (health IN ('unknown', 'healthy', 'watch', 'faulty')),
    checked_at      timestamptz,
    incident_id     uuid,
    PRIMARY KEY (release_id, environment)
);
-- The adoption job reads the environments seen in the last day.
CREATE INDEX IF NOT EXISTS release_environments_last_seen ON release_environments (last_seen DESC);

CREATE TABLE IF NOT EXISTS release_commits (
    release_id   uuid        NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
    sha          text        NOT NULL CHECK (length(sha) BETWEEN 4 AND 64),
    position     integer     NOT NULL CHECK (position >= 0),
    repository   text        NOT NULL DEFAULT '',
    message      text        NOT NULL DEFAULT '',
    author_name  text        NOT NULL DEFAULT '',
    author_email text        NOT NULL DEFAULT '',
    committed_at timestamptz,
    files        jsonb       NOT NULL DEFAULT '[]',
    PRIMARY KEY (release_id, sha)
);
CREATE INDEX IF NOT EXISTS release_commits_position ON release_commits (release_id, position);

-- +goose Down
DROP TABLE IF EXISTS release_commits;
DROP TABLE IF EXISTS release_environments;
DROP TABLE IF EXISTS releases;
ALTER TABLE projects DROP COLUMN IF EXISTS release_ordering;
