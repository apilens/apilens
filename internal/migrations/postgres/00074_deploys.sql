-- Deploys (Incidents v2 ticket 05, ADR 0019): a Deploy is inferred from the
-- first request carrying a new (release, commit) pair per project,
-- environment and app. An explicit POST /v1/deploys report (ClickHouse
-- api_deploys) is merged into the matching Deploy, adding its exact time
-- (reported_at) and URL.
--
-- app_id is the zero UUID only for a project-wide report that matched no
-- inferred Deploy. Releases are ordered by first_seen, never by name;
-- previous_id points at the Deploy of the same app and environment that was
-- first seen right before this one. Deploys are kept 400 days past last_seen.

-- +goose Up
CREATE TABLE deploys (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project_id  uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    app_id      uuid        NOT NULL,
    environment text        NOT NULL,
    release     text        NOT NULL,
    commit      text        NOT NULL DEFAULT '',
    first_seen  timestamptz NOT NULL,
    last_seen   timestamptz NOT NULL,
    source      text        NOT NULL CHECK (source IN ('inferred', 'reported', 'both')),
    url         text        NOT NULL DEFAULT '',
    reported_at timestamptz,
    rollback    boolean     NOT NULL DEFAULT false,
    previous_id bigint      REFERENCES deploys (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (project_id, app_id, environment, release, commit)
);
CREATE INDEX deploys_project_first_seen ON deploys (project_id, first_seen DESC);

-- One row: how far the inference job has read api_requests.
CREATE TABLE deploy_inference_state (
    singleton      boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    synced_through timestamptz NOT NULL
);

-- +goose Down
DROP TABLE deploy_inference_state;
DROP TABLE deploys;
