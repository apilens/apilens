-- The Releases feature (ADR 0026, migrations 00087 to 00090) is removed, to
-- be designed again from scratch. This drops what it stored:
--
--   releases, release_environments, release_commits
--                                 the release registry and its adoption
--   release_health_checks         the bad-release check's verdicts
--   incidents.cause_release_id    the release an Incident was blamed on
--   repository_connections, issue_suspects, issue_suspect_dismissals,
--   release_commit_fetches        the GitHub connection and suspect commits
--   issues.first_release, .last_release, .resolution, .resolved_in_release,
--   .resolved_in_commit, .regressed_in_release
--                                 Issue release tracking and resolve in a
--                                 release or commit
--   projects.release_ordering     time or semver release order
--
-- The release check's Detector settings go too; its past Alerts stay as
-- history. The raw release and commit attributes of telemetry rows are not
-- touched.

-- +goose Up
DELETE FROM detector_settings WHERE detector = 'release';
DROP TABLE IF EXISTS release_commit_fetches;
DROP TABLE IF EXISTS issue_suspect_dismissals;
DROP TABLE IF EXISTS issue_suspects;
DROP TABLE IF EXISTS repository_connections;
DROP TABLE IF EXISTS release_health_checks;
DROP INDEX IF EXISTS incidents_cause_release;
ALTER TABLE incidents DROP COLUMN IF EXISTS cause_release_id;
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
DROP TABLE IF EXISTS release_commits;
DROP TABLE IF EXISTS release_environments;
DROP TABLE IF EXISTS releases;
ALTER TABLE projects DROP COLUMN IF EXISTS release_ordering;

-- +goose Down
-- The schema of migrations 00087 to 00090 comes back empty (the dropped data
-- cannot), so their own Down sections still run on a further rollback.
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
    health_since    timestamptz,
    alert_id        uuid,
    PRIMARY KEY (release_id, environment)
);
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

ALTER TABLE issues
    ADD COLUMN IF NOT EXISTS first_release        text CHECK (length(first_release) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS last_release         text CHECK (length(last_release) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS resolution           text NOT NULL DEFAULT 'none'
                                                  CHECK (resolution IN ('none', 'now', 'next_release', 'in_release', 'in_commit')),
    ADD COLUMN IF NOT EXISTS resolved_in_release  text CHECK (length(resolved_in_release) BETWEEN 1 AND 128),
    ADD COLUMN IF NOT EXISTS resolved_in_commit   text CHECK (length(resolved_in_commit) BETWEEN 4 AND 64),
    ADD COLUMN IF NOT EXISTS regressed_in_release text CHECK (length(regressed_in_release) BETWEEN 1 AND 128);
CREATE INDEX IF NOT EXISTS issues_first_release ON issues (project_id, app_id, first_release) WHERE first_release IS NOT NULL;
CREATE INDEX IF NOT EXISTS issues_regressed_in_release ON issues (project_id, app_id, regressed_in_release) WHERE regressed_in_release IS NOT NULL;
CREATE INDEX IF NOT EXISTS issues_resolved_in_release ON issues (project_id, app_id, resolved_in_release) WHERE resolved_in_release IS NOT NULL;

ALTER TABLE incidents
    ADD COLUMN IF NOT EXISTS cause_release_id uuid REFERENCES releases (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS incidents_cause_release ON incidents (cause_release_id)
    WHERE cause_release_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS release_health_checks (
    id                  uuid        PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    release_id          uuid        NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
    environment         text        NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
    previous_release_id uuid        REFERENCES releases (id) ON DELETE SET NULL,
    first_checked_at    timestamptz NOT NULL,
    checked_at          timestamptz NOT NULL,
    verdict             text        NOT NULL CHECK (verdict IN ('healthy', 'watch', 'faulty', 'unknown')),
    reasons             jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(reasons) = 'array'),
    evidence            jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(evidence) = 'object')
);
CREATE INDEX IF NOT EXISTS release_health_checks_release
    ON release_health_checks (release_id, environment, checked_at DESC);
CREATE INDEX IF NOT EXISTS release_health_checks_checked ON release_health_checks (checked_at);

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
CREATE INDEX IF NOT EXISTS issue_suspects_release ON issue_suspects (release_id, sha) WHERE sha IS NOT NULL;

CREATE TABLE IF NOT EXISTS issue_suspect_dismissals (
    issue_id     uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    sha          text        NOT NULL CHECK (length(sha) BETWEEN 4 AND 64),
    dismissed_by uuid        REFERENCES users (id) ON DELETE SET NULL,
    dismissed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (issue_id, sha)
);

CREATE TABLE IF NOT EXISTS release_commit_fetches (
    release_id      uuid        PRIMARY KEY REFERENCES releases (id) ON DELETE CASCADE,
    attempts        integer     NOT NULL DEFAULT 0,
    done            boolean     NOT NULL DEFAULT false,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error      text        NOT NULL DEFAULT '',
    updated_at      timestamptz NOT NULL DEFAULT now()
);
