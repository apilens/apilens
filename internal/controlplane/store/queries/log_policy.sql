-- name: GetLogPolicy :one
-- The log policy row of an active app; no row means store every line.
SELECT lp.min_level, lp.drops, lp.updated_at, lp.updated_by
FROM log_policies lp
JOIN apps a ON a.id = lp.app_id
WHERE lp.app_id = @app_id AND a.deleted_at IS NULL;

-- name: UpsertLogPolicy :one
-- Replaces the minimum level and the drop rules (a JSON array).
INSERT INTO log_policies (app_id, min_level, drops, updated_at, updated_by)
VALUES (@app_id, @min_level, @drops, now(), @updated_by)
ON CONFLICT (app_id)
DO UPDATE SET min_level  = EXCLUDED.min_level,
              drops      = EXCLUDED.drops,
              updated_at = now(),
              updated_by = EXCLUDED.updated_by
RETURNING min_level, drops, updated_at, updated_by;

-- name: ListProjectLogPolicies :many
-- The log policy of every active app of a project that has one.
SELECT lp.app_id, lp.min_level, lp.drops
FROM log_policies lp
JOIN apps a ON a.id = lp.app_id
WHERE a.project_id = @project_id AND a.deleted_at IS NULL;
