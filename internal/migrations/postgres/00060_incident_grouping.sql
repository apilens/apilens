-- Incident grouping, auto-resolve, reopen and Recurrence.
--
-- incidents.clear_since: when the last of the Incident's Alerts cleared. An
-- unresolved Incident resolves once it has been clear for 10 minutes; a
-- firing Alert, or a person's reopen, clears it, so an Incident with no
-- firing Alerts that a person reopened stays open.
-- incidents.reopen_count: how many times the Incident was reopened.
-- incidents.recurrence_of: the earlier, resolved Incident with the same
-- cause that this one is a Recurrence of.

-- +goose Up
ALTER TABLE incidents
    ADD COLUMN IF NOT EXISTS clear_since   timestamptz,
    ADD COLUMN IF NOT EXISTS reopen_count  integer NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
    ADD COLUMN IF NOT EXISTS recurrence_of uuid REFERENCES incidents (id);
CREATE INDEX IF NOT EXISTS incidents_cause ON incidents (project_id, cause_key, resolved_at DESC);
CREATE INDEX IF NOT EXISTS incidents_recurrence_of ON incidents (recurrence_of) WHERE recurrence_of IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS incidents_recurrence_of;
DROP INDEX IF EXISTS incidents_cause;
ALTER TABLE incidents
    DROP COLUMN IF EXISTS recurrence_of,
    DROP COLUMN IF EXISTS reopen_count,
    DROP COLUMN IF EXISTS clear_since;
