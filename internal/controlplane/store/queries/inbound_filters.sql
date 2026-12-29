-- name: GetInboundFilters :one
-- The inbound filters of a project; no row means the defaults apply.
SELECT health_checks, bots, localhost, paths, ips, updated_at, updated_by
FROM inbound_filters
WHERE project_id = @project_id;

-- name: UpsertInboundFilters :one
INSERT INTO inbound_filters (project_id, health_checks, bots, localhost, paths, ips, updated_at, updated_by)
VALUES (@project_id, @health_checks, @bots, @localhost, @paths, @ips, now(), sqlc.narg(updated_by)::uuid)
ON CONFLICT (project_id)
DO UPDATE SET health_checks = EXCLUDED.health_checks,
              bots          = EXCLUDED.bots,
              localhost     = EXCLUDED.localhost,
              paths         = EXCLUDED.paths,
              ips           = EXCLUDED.ips,
              updated_at    = now(),
              updated_by    = EXCLUDED.updated_by
RETURNING health_checks, bots, localhost, paths, ips, updated_at, updated_by;
