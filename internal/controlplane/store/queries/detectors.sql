-- name: ListDetectorApps :many
-- The active apps of every active project where a Detector is on (no
-- settings row means on): what the Detector evaluates and names Incidents
-- after.
SELECT a.id, a.project_id, a.name
FROM apps a
JOIN projects p ON p.id = a.project_id
WHERE a.deleted_at IS NULL AND p.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM detector_settings s
                  WHERE s.project_id = p.id AND s.detector = @detector::text AND NOT s.enabled);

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
INSERT INTO detector_settings (project_id, detector, enabled, updated_by, updated_at)
VALUES (@project_id, @detector, @enabled, sqlc.narg(updated_by), now())
ON CONFLICT (project_id, detector) DO UPDATE
SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()
RETURNING *;
