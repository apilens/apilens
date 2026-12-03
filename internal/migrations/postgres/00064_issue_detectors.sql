-- The Issue Detectors (Incidents ticket 14): New Issue and Issue escalation.
--
--   issues 1 ── * issue_escalation_limits.issue_id
--
-- alert_events.fingerprint: the Fingerprint an Issue Detector's Alert fired
-- on; NULL for every other Alert. At most one Alert is open per Detector,
-- scope and Fingerprint.
--
-- issue_escalation_limits: an Issue's hourly occurrence limit in one
-- environment, recomputed once a day from the previous week's hourly counts
-- (computed_at). hourly_limit 0 means the Issue had no history to derive a
-- limit from; it is not judged until the next recomputation.

-- +goose Up
ALTER TABLE alert_events
    ADD COLUMN IF NOT EXISTS fingerprint text CHECK (fingerprint ~ '^[0-9a-f]{16}$');

DROP INDEX IF EXISTS alert_events_detector_open;
CREATE UNIQUE INDEX IF NOT EXISTS alert_events_detector_open
    ON alert_events (project_id, detector, app_id, environment, coalesce(endpoint, ''), coalesce(fingerprint, ''))
    WHERE kind = 'detector' AND state = 'triggered';

CREATE TABLE IF NOT EXISTS issue_escalation_limits (
    issue_id     uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    environment  text        NOT NULL,
    hourly_limit float8      NOT NULL CHECK (hourly_limit >= 0),
    computed_at  timestamptz NOT NULL,
    PRIMARY KEY (issue_id, environment)
);

-- +goose Down
DROP TABLE IF EXISTS issue_escalation_limits;
DROP INDEX IF EXISTS alert_events_detector_open;
DELETE FROM alert_events WHERE kind = 'detector' AND fingerprint IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS alert_events_detector_open
    ON alert_events (project_id, detector, app_id, environment, coalesce(endpoint, ''))
    WHERE kind = 'detector' AND state = 'triggered';
ALTER TABLE alert_events DROP COLUMN IF EXISTS fingerprint;
