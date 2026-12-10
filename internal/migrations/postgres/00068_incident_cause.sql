-- Cause and Related issues (Incidents ticket 15): which Issue explains an
-- Incident.
--
-- incidents.cause_fingerprint: the Fingerprint of the Issue behind at least
-- half of the Incident's failing requests (cause_share, 0 to 1), recomputed
-- every 5 minutes while the Incident is unresolved (cause_at is when it was
-- last looked at). A person's choice sets cause_edited and is never
-- overwritten; its cause_share is NULL.
--
-- incident_related_issues: the Fingerprints behind 10 to 50% of the failures
-- (share, 0 to 1). An Alert whose Fingerprint is the Cause or one of these
-- joins the Incident, and Reopen and Recurrence match on the Cause.

-- +goose Up
ALTER TABLE incidents
    ADD COLUMN IF NOT EXISTS cause_fingerprint text CHECK (cause_fingerprint ~ '^[0-9a-f]{16}$'),
    ADD COLUMN IF NOT EXISTS cause_share       double precision CHECK (cause_share BETWEEN 0 AND 1),
    ADD COLUMN IF NOT EXISTS cause_edited      boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS cause_at          timestamptz;
CREATE INDEX IF NOT EXISTS incidents_cause_fingerprint ON incidents (project_id, cause_fingerprint)
    WHERE cause_fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS incident_related_issues (
    incident_id uuid             NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    fingerprint text             NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{16}$'),
    share       double precision NOT NULL CHECK (share BETWEEN 0 AND 1),
    PRIMARY KEY (incident_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS incident_related_issues_fingerprint ON incident_related_issues (fingerprint);

-- +goose Down
DROP TABLE IF EXISTS incident_related_issues;
DROP INDEX IF EXISTS incidents_cause_fingerprint;
ALTER TABLE incidents
    DROP COLUMN IF EXISTS cause_at,
    DROP COLUMN IF EXISTS cause_edited,
    DROP COLUMN IF EXISTS cause_share,
    DROP COLUMN IF EXISTS cause_fingerprint;
