-- Detectors (ADR 0016): built-in Alert sources that judge a project's traffic
-- without a rule. Error burn is the first.
--
--   projects 1 ── * detector_settings.project_id
--   projects 1 ── * detector_state.project_id
--   apps     1 ── * detector_state.app_id
--   projects 1 ── * alert_events.project_id   (kind detector)
--
-- detector_settings: a project's on/off switch per Detector. No row means
-- the Detector is on.
--
-- detector_state: where each scope of a Detector stands, only while it is
-- not ok (no row means ok, so healthy endpoints cost no writes). scope_key
-- is '' for the app-level view or the endpoint ("GET /orders/{id}").
-- evaluated_at makes a replayed evaluation a no-op, as alert_rule_state does.
--
-- alert_events gains kind 'detector': an Alert of a Detector carries the
-- Detector key, the scope it fired on (project, app, environment, optional
-- endpoint), the observed value and the target (baseline). At most one is
-- open per Detector and scope.

-- +goose Up
CREATE TABLE IF NOT EXISTS detector_settings (
    project_id uuid        NOT NULL REFERENCES projects (id),
    detector   text        NOT NULL,
    enabled    boolean     NOT NULL DEFAULT true,
    updated_by uuid        REFERENCES users (id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, detector)
);

CREATE TABLE IF NOT EXISTS detector_state (
    project_id   uuid        NOT NULL REFERENCES projects (id),
    detector     text        NOT NULL,
    app_id       uuid        NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
    environment  text        NOT NULL,
    scope_key    text        NOT NULL,
    status       text        NOT NULL CHECK (status IN ('pending', 'triggered', 'resolving')),
    status_since timestamptz NOT NULL,
    evaluated_at timestamptz NOT NULL,
    PRIMARY KEY (project_id, detector, app_id, environment, scope_key)
);

ALTER TABLE alert_events
    ADD COLUMN IF NOT EXISTS project_id  uuid REFERENCES projects (id),
    ADD COLUMN IF NOT EXISTS app_id      uuid REFERENCES apps (id),
    ADD COLUMN IF NOT EXISTS environment text CHECK (length(environment) BETWEEN 1 AND 64),
    ADD COLUMN IF NOT EXISTS endpoint    text CHECK (length(endpoint) <= 512),
    ADD COLUMN IF NOT EXISTS detector    text,
    ADD COLUMN IF NOT EXISTS baseline    float8,
    DROP CONSTRAINT IF EXISTS alert_events_kind_check,
    ADD CONSTRAINT alert_events_kind_check CHECK (kind IN ('threshold', 'uptime', 'health_check', 'detector')),
    DROP CONSTRAINT IF EXISTS alert_events_kind_scope,
    ADD CONSTRAINT alert_events_kind_scope CHECK (CASE kind
        WHEN 'threshold' THEN health_check_id IS NULL
        WHEN 'uptime' THEN rule_id IS NULL AND health_check_id IS NULL
            AND monitor_app_id IS NOT NULL AND monitor_environment IS NOT NULL
        WHEN 'detector' THEN rule_id IS NULL AND monitor_app_id IS NULL AND health_check_id IS NULL
            AND project_id IS NOT NULL AND app_id IS NOT NULL AND environment IS NOT NULL
            AND detector IS NOT NULL
        ELSE rule_id IS NULL AND monitor_app_id IS NULL AND health_check_id IS NOT NULL END);
CREATE UNIQUE INDEX IF NOT EXISTS alert_events_detector_open
    ON alert_events (project_id, detector, app_id, environment, coalesce(endpoint, ''))
    WHERE kind = 'detector' AND state = 'triggered';

-- +goose Down
WITH gone AS (DELETE FROM alert_events WHERE kind = 'detector' RETURNING incident_id)
DELETE FROM incidents WHERE id IN (SELECT incident_id FROM gone WHERE incident_id IS NOT NULL);
DROP INDEX IF EXISTS alert_events_detector_open;
ALTER TABLE alert_events
    DROP CONSTRAINT IF EXISTS alert_events_kind_scope,
    ADD CONSTRAINT alert_events_kind_scope CHECK (CASE kind
        WHEN 'threshold' THEN health_check_id IS NULL
        WHEN 'uptime' THEN rule_id IS NULL AND health_check_id IS NULL
            AND monitor_app_id IS NOT NULL AND monitor_environment IS NOT NULL
        ELSE rule_id IS NULL AND monitor_app_id IS NULL AND health_check_id IS NOT NULL END),
    DROP CONSTRAINT IF EXISTS alert_events_kind_check,
    ADD CONSTRAINT alert_events_kind_check CHECK (kind IN ('threshold', 'uptime', 'health_check')),
    DROP COLUMN IF EXISTS baseline,
    DROP COLUMN IF EXISTS detector,
    DROP COLUMN IF EXISTS endpoint,
    DROP COLUMN IF EXISTS environment,
    DROP COLUMN IF EXISTS app_id,
    DROP COLUMN IF EXISTS project_id;
DROP TABLE IF EXISTS detector_state;
DROP TABLE IF EXISTS detector_settings;
