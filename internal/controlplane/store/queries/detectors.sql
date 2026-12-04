-- name: ListDetectorApps :many
-- The active apps of every active project where a Detector is on, with the
-- Sensitivity it runs at: an app's own setting wins over the project's, and
-- no settings row means on at medium. What the Detector evaluates and names
-- Incidents after.
SELECT a.id, a.project_id, a.name,
       COALESCE(o.sensitivity, s.sensitivity, 'medium')::text AS sensitivity
FROM apps a
JOIN projects p ON p.id = a.project_id
LEFT JOIN detector_settings s ON s.project_id = p.id AND s.detector = @detector::text
LEFT JOIN detector_app_settings o ON o.app_id = a.id AND o.detector = @detector::text
WHERE a.deleted_at IS NULL AND p.deleted_at IS NULL
  AND COALESCE(o.enabled, s.enabled, true);

-- name: ListDetectorStates :many
-- Every scope of a Detector that is not ok.
SELECT * FROM detector_state WHERE detector = @detector::text;

-- name: LockDetectorScope :exec
-- Serialises the evaluations of one scope for the rest of the transaction,
-- so two runs cannot step it at once.
SELECT pg_advisory_xact_lock(hashtextextended(@scope::text, 0));

-- name: GetDetectorState :one
-- A scope's state; pgx.ErrNoRows when it is ok.
SELECT * FROM detector_state
WHERE project_id = @project_id AND detector = @detector::text AND app_id = @app_id
  AND environment = @environment AND scope_key = @scope_key;

-- name: UpsertDetectorState :exec
INSERT INTO detector_state (project_id, detector, app_id, environment, scope_key, status, status_since, evaluated_at)
VALUES (@project_id, @detector, @app_id, @environment, @scope_key, @status, @status_since, @evaluated_at)
ON CONFLICT (project_id, detector, app_id, environment, scope_key) DO UPDATE
SET status = EXCLUDED.status, status_since = EXCLUDED.status_since, evaluated_at = EXCLUDED.evaluated_at;

-- name: DeleteDetectorState :exec
DELETE FROM detector_state
WHERE project_id = @project_id AND detector = @detector::text AND app_id = @app_id
  AND environment = @environment AND scope_key = @scope_key;

-- name: OpenDetectorAlertEvent :one
-- Opens a triggered Alert of a Detector. A scope has at most one open Alert,
-- so this fails with a unique violation (alert_events_detector_open) while
-- one is open.
INSERT INTO alert_events (id, kind, project_id, app_id, environment, endpoint, detector, value, baseline,
                          started_at, source_name, fingerprint)
VALUES (@id, 'detector', @project_id, @app_id, @environment, sqlc.narg(endpoint), @detector, @value, @baseline,
        @started_at, @source_name, sqlc.narg(fingerprint))
RETURNING *;

-- name: GetOpenDetectorAlertEvent :one
-- A scope's open Alert; pgx.ErrNoRows when none is open.
SELECT * FROM alert_events
WHERE kind = 'detector' AND project_id = @project_id AND detector = @detector::text AND app_id = @app_id
  AND environment = @environment AND coalesce(endpoint, '') = @endpoint::text
  AND coalesce(fingerprint, '') = @fingerprint::text AND state = 'triggered';

-- name: ListDetectorSettings :many
-- A project's Detector switches; a Detector without a row is on.
SELECT * FROM detector_settings WHERE project_id = @project_id ORDER BY detector;

-- name: UpsertDetectorSetting :one
INSERT INTO detector_settings (project_id, detector, enabled, sensitivity, updated_by, updated_at)
VALUES (@project_id, @detector, @enabled, @sensitivity, sqlc.narg(updated_by), now())
ON CONFLICT (project_id, detector) DO UPDATE
SET enabled = EXCLUDED.enabled, sensitivity = EXCLUDED.sensitivity, updated_by = EXCLUDED.updated_by, updated_at = now()
RETURNING *;

-- name: ListDetectorAppSettings :many
-- A project's per-app overrides of its Detectors.
SELECT * FROM detector_app_settings WHERE project_id = @project_id ORDER BY detector, app_id;

-- name: UpsertDetectorAppSetting :one
-- A NULL enabled or sensitivity defers to the project's setting.
INSERT INTO detector_app_settings (project_id, detector, app_id, enabled, sensitivity, updated_by, updated_at)
VALUES (@project_id, @detector, @app_id, sqlc.narg(enabled), sqlc.narg(sensitivity), sqlc.narg(updated_by), now())
ON CONFLICT (project_id, detector, app_id) DO UPDATE
SET enabled = EXCLUDED.enabled, sensitivity = EXCLUDED.sensitivity, updated_by = EXCLUDED.updated_by, updated_at = now()
RETURNING *;

-- name: DeleteDetectorAppSetting :execrows
DELETE FROM detector_app_settings WHERE project_id = @project_id AND detector = @detector::text AND app_id = @app_id;

-- name: ListDetectorExclusions :many
SELECT * FROM detector_exclusions WHERE project_id = @project_id ORDER BY detector, created_at, id;

-- name: ListDetectorExclusionsOf :many
-- Every project's Exclusions of one Detector: what the engine leaves out.
SELECT * FROM detector_exclusions WHERE detector = @detector::text;

-- name: CreateDetectorExclusion :one
-- Fails with a unique violation (detector_exclusions_unique) when the
-- Exclusion exists.
INSERT INTO detector_exclusions (id, project_id, detector, kind, app_id, value, created_by)
VALUES (@id, @project_id, @detector, @kind, sqlc.narg(app_id), @value, sqlc.narg(created_by))
RETURNING *;

-- name: DeleteDetectorExclusion :one
DELETE FROM detector_exclusions WHERE project_id = @project_id AND id = @id RETURNING *;

-- name: ListMutes :many
-- A project's Mutes that have not ended.
SELECT * FROM mutes WHERE project_id = @project_id AND ends_at > @at ORDER BY starts_at, id;

-- name: CreateMute :one
INSERT INTO mutes (id, project_id, detector, rule_id, app_id, endpoint, starts_at, ends_at, created_by)
VALUES (@id, @project_id, sqlc.narg(detector), sqlc.narg(rule_id), sqlc.narg(app_id), sqlc.narg(endpoint), @starts_at, @ends_at, sqlc.narg(created_by))
RETURNING *;

-- name: DeleteMute :one
DELETE FROM mutes WHERE project_id = @project_id AND id = @id RETURNING *;

-- name: FindActiveMuteForIncident :one
-- A Mute covering one of the Incident's firing Alerts at a moment;
-- pgx.ErrNoRows when none does. A Detector's Mute covers its Alerts of the
-- Mute's app and endpoint, a rule's covers the rule's.
SELECT m.* FROM mutes m
JOIN alert_events ae ON ae.incident_id = @incident_id AND ae.state = 'triggered'
WHERE m.starts_at <= @at AND m.ends_at > @at
  AND ((m.detector IS NOT NULL AND ae.kind = 'detector' AND ae.detector = m.detector AND ae.project_id = m.project_id
        AND (m.app_id IS NULL OR m.app_id = ae.app_id)
        AND (m.endpoint IS NULL OR m.endpoint = coalesce(ae.endpoint, '')))
    OR (m.rule_id IS NOT NULL AND ae.rule_id = m.rule_id))
ORDER BY m.ends_at DESC
LIMIT 1;

-- name: SetIncidentMuted :exec
UPDATE incidents SET muted = @muted WHERE id = @id;

-- name: GetIncidentMuted :one
SELECT muted FROM incidents WHERE id = @id;
