-- Issues (ADR 0017, Incidents ticket 11): a defect that keeps recurring, one
-- per app and Fingerprint across environments (the same defect in staging and
-- production is one Issue). A one-minute job (issues.upkeep) keeps them fresh
-- from the ClickHouse error rollups; the Postgres rows are the durable state,
-- so an Issue keeps its identity and its first-seen time after its raw
-- occurrences age out of ClickHouse.
--
--   source       'exception' (this ticket) or 'response' (error responses)
--   culprit      the top in-app frame, else the normalised message
--   status       unresolved | resolved | ignored (triage comes with ticket 12)
--   first_seen / last_seen  across every environment
--
-- issue_environment_counts is the lifetime occurrence count per environment.
-- issue_upkeep_state.synced_through is the end of the last minute the job
-- counted for a project: later runs read from there, so a minute is counted
-- once.
--
-- Rows follow their project or app: the purge hard-deletes apps, which takes
-- their Issues along.

-- +goose Up
CREATE TABLE IF NOT EXISTS issues (
    id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    app_id              uuid        NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
    fingerprint         text        NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{16}$'),
    fingerprint_version smallint    NOT NULL,
    source              text        NOT NULL CHECK (source IN ('exception', 'response')),
    status_code         integer     CHECK (status_code BETWEEN 100 AND 599),
    title               text        NOT NULL,
    culprit             text        NOT NULL DEFAULT '',
    status              text        NOT NULL DEFAULT 'unresolved'
                                    CHECK (status IN ('unresolved', 'resolved', 'ignored')),
    regressed           boolean     NOT NULL DEFAULT false,
    regressed_at        timestamptz,
    first_seen          timestamptz NOT NULL,
    last_seen           timestamptz NOT NULL,
    resolved_at         timestamptz,
    ignored_at          timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT issues_identity UNIQUE (project_id, app_id, fingerprint_version, fingerprint)
);
CREATE INDEX IF NOT EXISTS issues_list ON issues (project_id, status, last_seen DESC);

CREATE TABLE IF NOT EXISTS issue_environment_counts (
    issue_id    uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    environment text        NOT NULL,
    occurrences bigint      NOT NULL CHECK (occurrences >= 0),
    first_seen  timestamptz NOT NULL,
    last_seen   timestamptz NOT NULL,
    PRIMARY KEY (issue_id, environment)
);

CREATE TABLE IF NOT EXISTS issue_upkeep_state (
    project_id     uuid        PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
    synced_through timestamptz NOT NULL
);

-- +goose Down
DROP TABLE IF EXISTS issue_upkeep_state;
DROP TABLE IF EXISTS issue_environment_counts;
DROP TABLE IF EXISTS issues;
