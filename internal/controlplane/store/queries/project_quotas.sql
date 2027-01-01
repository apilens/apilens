-- Per-project ingest quotas (projects.quota_*). NULL uses the install
-- default (ingest.quota.*), 0 means unlimited. The ingest edge reads them
-- with the API key (GetActiveAPIKeyByHash).

-- name: GetProjectIngestQuotas :one
SELECT quota_records_per_minute, quota_bytes_per_day
FROM projects
WHERE id = @id AND deleted_at IS NULL;

-- name: SetProjectIngestQuotas :exec
UPDATE projects
SET quota_records_per_minute = sqlc.narg(records_per_minute)::integer,
    quota_bytes_per_day      = sqlc.narg(bytes_per_day)::bigint
WHERE id = @id AND deleted_at IS NULL;
