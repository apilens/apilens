-- name: ListHealthCandidates :many
-- The release environments the release check may judge (ADR 0026): an app's
-- releases seen in the environment since @since and not checked since
-- @checked_before. A release environment settles once it was adopted before
-- @settle_before and its verdict has not changed since then: it is no longer
-- re-checked, unless it is faulty (so its Alert can still clear). The job
-- itself decides which of these are due (15 minutes or min_requests).
SELECT r.project_id, r.app_id::uuid AS app_id, a.name AS app_name, r.version, p.release_ordering,
       e.release_id, e.environment, e.first_seen, e.last_seen, e.first_deploy_at, e.adopted_at,
       e.health, e.health_since, e.checked_at, e.incident_id, e.alert_id
FROM release_environments e
JOIN releases r ON r.id = e.release_id
JOIN apps a ON a.id = r.app_id AND a.deleted_at IS NULL
JOIN projects p ON p.id = r.project_id AND p.deleted_at IS NULL
WHERE e.last_seen >= @since
  AND (e.checked_at IS NULL OR e.checked_at < @checked_before)
  AND NOT (
      e.adopted_at IS NOT NULL AND e.adopted_at < @settle_before
      AND coalesce(e.health_since, e.adopted_at) < @settle_before
      AND e.health <> 'faulty'
  )
ORDER BY r.project_id, r.app_id, e.environment, e.first_seen;

-- name: ListReleasesForHealth :many
-- The releases of an app seen in an environment, with when they were first
-- and last seen and adopted there: what the check orders to find the
-- previous release.
SELECT r.id, r.version, r.semver_major, r.semver_minor, r.semver_patch, r.semver_prerelease, r.semver_build,
       e.first_seen, e.last_seen, e.adopted_at
FROM releases r
JOIN release_environments e ON e.release_id = r.id AND e.environment = @environment::text
WHERE r.project_id = @project_id AND r.app_id = @app_id
ORDER BY e.first_seen DESC, r.id
LIMIT 5000;

-- name: GetLatestReleaseHealthCheck :one
-- The latest check of a release environment; pgx.ErrNoRows before the first.
SELECT c.*, pr.version AS previous_version
FROM release_health_checks c
LEFT JOIN releases pr ON pr.id = c.previous_release_id
WHERE c.release_id = @release_id AND c.environment = @environment
ORDER BY c.checked_at DESC
LIMIT 1;

-- name: GetLatestFaultyReleaseHealthCheck :one
-- The latest faulty check of a release environment: the evidence an
-- Incident blamed on the release shows.
SELECT c.*, pr.version AS previous_version
FROM release_health_checks c
LEFT JOIN releases pr ON pr.id = c.previous_release_id
WHERE c.release_id = @release_id AND c.environment = @environment AND c.verdict = 'faulty'
ORDER BY c.checked_at DESC
LIMIT 1;

-- name: InsertReleaseHealthCheck :exec
INSERT INTO release_health_checks (id, project_id, release_id, environment, previous_release_id, first_checked_at,
                                   checked_at, verdict, reasons, evidence)
VALUES (@id, @project_id, @release_id, @environment, sqlc.narg(previous_release_id), @checked_at,
        @checked_at, @verdict, @reasons, @evidence);

-- name: UpdateReleaseHealthCheck :exec
-- Refreshes the latest check while its verdict and previous release hold.
UPDATE release_health_checks
SET checked_at = @checked_at, reasons = @reasons, evidence = @evidence
WHERE id = @id;

-- name: SetReleaseHealth :exec
-- Records a check on its release environment: the verdict, when it was
-- checked and since when the verdict holds, and the Alert and Incident the
-- check raised (null once cleared; incident_id keeps the last Incident).
UPDATE release_environments
SET health = @health, checked_at = @checked_at, health_since = @health_since,
    alert_id = sqlc.narg(alert_id)::uuid, incident_id = sqlc.narg(incident_id)::uuid
WHERE release_id = @release_id AND environment = @environment;

-- name: PurgeReleaseHealthChecks :execrows
-- Deletes the checks past their retention.
DELETE FROM release_health_checks WHERE checked_at < @before;

-- name: PurgeProjectReleaseHealthChecks :execrows
-- Deletes a purged project's release checks.
DELETE FROM release_health_checks WHERE project_id = @project_id;

-- name: IsDetectorEnabledForApp :one
-- Whether a Detector is on for an app: the app's own setting wins over the
-- project's, and no row means on.
SELECT COALESCE(o.enabled, s.enabled, true)::boolean AS enabled
FROM apps a
LEFT JOIN detector_settings s ON s.project_id = a.project_id AND s.detector = @detector::text
LEFT JOIN detector_app_settings o ON o.app_id = a.id AND o.detector = @detector::text
WHERE a.id = @app_id;

-- name: SetIncidentCauseRelease :exec
-- Blames an Incident on a release, unless it already is on one.
UPDATE incidents SET cause_release_id = @release_id, updated_at = now()
WHERE id = @id AND cause_release_id IS NULL;

-- name: GetIncidentCauseRelease :one
-- The release an Incident is blamed on, with its life in the Incident's
-- environment.
SELECT r.id, r.version, r.app_id, e.environment, e.first_seen, e.first_deploy_at
FROM releases r
JOIN release_environments e ON e.release_id = r.id AND e.environment = @environment::text
WHERE r.id = @id;
