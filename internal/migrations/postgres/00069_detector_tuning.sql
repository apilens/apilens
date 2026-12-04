-- Detector tuning (ADR 0016, Incidents ticket 19): Sensitivity, per-app
-- overrides, Exclusions and Mutes.
--
--   projects 1 ── * detector_settings.project_id       (+ sensitivity)
--   projects 1 ── * detector_app_settings.project_id
--   apps     1 ── * detector_app_settings.app_id
--   projects 1 ── * detector_exclusions.project_id
--   projects 1 ── * mutes.project_id
--   incidents.muted: the Incident opened while a Mute covered its Alert
--
-- detector_settings.sensitivity is low, medium or high; it only matters to
-- the Detectors judged against a Baseline.
--
-- detector_app_settings: an app's own on/off and Sensitivity for a Detector;
-- a NULL column defers to the project's setting.
--
-- detector_exclusions: keeps an app, an endpoint ("METHOD /route") or a
-- status code out of one Detector for good. app_id narrows an endpoint or
-- status code Exclusion to one app; for kind 'app' it is the app itself.
--
-- mutes: silences a Detector (detector, optionally narrowed to an app or an
-- endpoint) or one Alert rule (rule_id) from starts_at to ends_at. An
-- Incident that opens meanwhile is still recorded but sends no notification.

-- +goose Up
ALTER TABLE detector_settings
    ADD COLUMN IF NOT EXISTS sensitivity text NOT NULL DEFAULT 'medium'
        CHECK (sensitivity IN ('low', 'medium', 'high'));

CREATE TABLE IF NOT EXISTS detector_app_settings (
    project_id  uuid        NOT NULL REFERENCES projects (id),
    detector    text        NOT NULL,
    app_id      uuid        NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
    enabled     boolean,
    sensitivity text        CHECK (sensitivity IN ('low', 'medium', 'high')),
    updated_by  uuid        REFERENCES users (id) ON DELETE SET NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, detector, app_id)
);

CREATE TABLE IF NOT EXISTS detector_exclusions (
    id         uuid PRIMARY KEY,
    project_id uuid        NOT NULL REFERENCES projects (id),
    detector   text        NOT NULL,
    kind       text        NOT NULL CHECK (kind IN ('app', 'endpoint', 'status_code')),
    app_id     uuid        REFERENCES apps (id) ON DELETE CASCADE,
    value      text        NOT NULL DEFAULT '' CHECK (length(value) <= 512),
    created_by uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT detector_exclusions_shape CHECK (CASE kind
        WHEN 'app' THEN app_id IS NOT NULL AND value = ''
        ELSE value <> '' END)
);
CREATE UNIQUE INDEX IF NOT EXISTS detector_exclusions_unique
    ON detector_exclusions (project_id, detector, kind, coalesce(app_id, '00000000-0000-0000-0000-000000000000'), value);

CREATE TABLE IF NOT EXISTS mutes (
    id         uuid PRIMARY KEY,
    project_id uuid        NOT NULL REFERENCES projects (id),
    detector   text,
    rule_id    uuid        REFERENCES alert_rules (id) ON DELETE CASCADE,
    app_id     uuid        REFERENCES apps (id) ON DELETE CASCADE,
    endpoint   text        CHECK (length(endpoint) <= 512),
    starts_at  timestamptz NOT NULL,
    ends_at    timestamptz NOT NULL,
    created_by uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT mutes_window CHECK (ends_at > starts_at),
    CONSTRAINT mutes_target CHECK ((detector IS NULL) <> (rule_id IS NULL)),
    CONSTRAINT mutes_rule_unnarrowed CHECK (rule_id IS NULL OR (app_id IS NULL AND endpoint IS NULL))
);
CREATE INDEX IF NOT EXISTS mutes_project_ends ON mutes (project_id, ends_at);

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS muted boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS muted;
DROP TABLE IF EXISTS mutes;
DROP TABLE IF EXISTS detector_exclusions;
DROP TABLE IF EXISTS detector_app_settings;
ALTER TABLE detector_settings DROP COLUMN IF EXISTS sensitivity;
