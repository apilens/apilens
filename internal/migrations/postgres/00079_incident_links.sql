-- Incident links (Incidents v2, ADR 0020): a record between two Incidents of
-- one project that stay separate. kind origin: incident_id (the caller)
-- names related_incident_id, the open Incident of its Origin app, as its
-- likely origin. kind shared_dependency (later): both depend on one failing
-- Dependency; the pair is stored once.
--
-- Links are recomputed on each Evidence refresh while the caller is open and
-- never change once it resolved.

-- +goose Up
CREATE TABLE IF NOT EXISTS incident_links (
    id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind                text        NOT NULL CHECK (kind IN ('origin', 'shared_dependency')),
    incident_id         uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    related_incident_id uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT incident_links_distinct CHECK (incident_id <> related_incident_id),
    CONSTRAINT incident_links_unique UNIQUE (kind, incident_id, related_incident_id)
);
CREATE INDEX IF NOT EXISTS incident_links_related ON incident_links (related_incident_id);

-- +goose Down
DROP TABLE IF EXISTS incident_links;
