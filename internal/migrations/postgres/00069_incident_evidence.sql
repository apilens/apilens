-- Incident Evidence (ADR 0014, Incidents ticket 22): what explains an Incident,
-- kept after the raw requests, spans and rollups it was read from expire.
--
-- One row per (Incident, version). Evidence is captured when the Incident
-- opens and every 5 minutes while it is open; it is frozen when the Incident
-- resolves and a frozen version never changes. A reopened Incident captures
-- into a new version and keeps the earlier ones.
--
-- redaction_version names the privacy policies applied at capture time, so a
-- reader can tell which deny list a bundle was masked with. bundle holds the
-- Breakdowns, request samples with their traces, metric curve, Affected
-- consumers and linked Issue summaries; bundle_bytes is its size.
--
-- Retention is 400 days from captured_at (incidents.evidence_retention job).

-- +goose Up
CREATE TABLE IF NOT EXISTS incident_evidence (
    incident_id       uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    version           integer     NOT NULL CHECK (version > 0),
    schema_version    smallint    NOT NULL,
    captured_at       timestamptz NOT NULL,
    frozen            boolean     NOT NULL DEFAULT false,
    redaction_version text        NOT NULL,
    window_start      timestamptz NOT NULL,
    window_end        timestamptz NOT NULL,
    bundle            jsonb       NOT NULL CHECK (jsonb_typeof(bundle) = 'object'),
    bundle_bytes      integer     NOT NULL,
    PRIMARY KEY (incident_id, version)
);
CREATE INDEX IF NOT EXISTS incident_evidence_captured ON incident_evidence (captured_at);

-- +goose Down
DROP TABLE IF EXISTS incident_evidence;
