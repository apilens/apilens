-- External links (Incidents ticket 24): URLs people paste onto an Incident or
-- an Issue, with an optional title. Exactly one of incident_id and issue_id
-- is set; deleting either target deletes its links. provider is github when
-- the URL is a GitHub issue or pull request (external_id "owner/repo#n"),
-- otherwise generic. remote_state, remote_state_reason, sync_state and
-- last_synced_at stay NULL in v1; they exist so automatic GitHub sync can
-- arrive without a schema change. created_by is NULL once the user is deleted.

-- +goose Up
CREATE TABLE IF NOT EXISTS external_links (
    id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id          uuid        NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    incident_id         uuid        REFERENCES incidents (id) ON DELETE CASCADE,
    issue_id            uuid        REFERENCES issues (id) ON DELETE CASCADE,
    provider            text        NOT NULL CHECK (provider IN ('github', 'generic')),
    external_id         text        NOT NULL DEFAULT '',
    url                 text        NOT NULL,
    title               text        NOT NULL DEFAULT '',
    remote_state        text,
    remote_state_reason text,
    sync_state          text,
    last_synced_at      timestamptz,
    created_by          uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CHECK ((incident_id IS NULL) <> (issue_id IS NULL))
);
CREATE INDEX IF NOT EXISTS external_links_incident_idx ON external_links (incident_id, created_at) WHERE incident_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS external_links_issue_idx ON external_links (issue_id, created_at) WHERE issue_id IS NOT NULL;

-- +goose Down
DROP TABLE IF EXISTS external_links;
