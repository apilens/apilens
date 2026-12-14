-- Releases (ADR 0026): found in the data by ingest (internal/releases
-- Registry), enriched by CI (POST /v1/releases), staged by the adoption job
-- and read by the Releases views.

-- name: TouchRelease :one
-- Records that data named a version of an app in an environment at
-- seen_at: creates the release (with its parsed semver) and its environment
-- row when they are new, else widens first/last seen. A head commit is kept
-- once known; source is how the release was first found. deployed_at, when
-- set, is a deploy of it to the environment: first_deploy_at keeps the
-- earliest. created reports whether the release row is new.
WITH r AS (
    INSERT INTO releases (
        project_id, app_id, version, semver_major, semver_minor, semver_patch,
        semver_prerelease, semver_build, commit, first_seen, last_seen, source
    )
    VALUES (
        @project_id, sqlc.narg(app_id)::uuid, @version, sqlc.narg(semver_major)::bigint,
        sqlc.narg(semver_minor)::bigint, sqlc.narg(semver_patch)::bigint,
        @semver_prerelease, @semver_build, @commit, @seen_at, @seen_at, @source
    )
    ON CONFLICT ON CONSTRAINT releases_identity DO UPDATE SET
        first_seen = LEAST(releases.first_seen, EXCLUDED.first_seen),
        last_seen  = GREATEST(releases.last_seen, EXCLUDED.last_seen),
        commit     = CASE WHEN releases.commit = '' THEN EXCLUDED.commit ELSE releases.commit END
    RETURNING id, (xmax = 0) AS created
)
INSERT INTO release_environments (release_id, environment, first_seen, last_seen, first_deploy_at)
SELECT r.id, @environment::text, @seen_at, @seen_at, sqlc.narg(deployed_at)::timestamptz FROM r
ON CONFLICT (release_id, environment) DO UPDATE SET
    first_seen      = LEAST(release_environments.first_seen, EXCLUDED.first_seen),
    last_seen       = GREATEST(release_environments.last_seen, EXCLUDED.last_seen),
    first_deploy_at = CASE
        WHEN EXCLUDED.first_deploy_at IS NULL THEN release_environments.first_deploy_at
        WHEN release_environments.first_deploy_at IS NULL THEN EXCLUDED.first_deploy_at
        ELSE LEAST(release_environments.first_deploy_at, EXCLUDED.first_deploy_at)
    END
RETURNING release_id, (SELECT created FROM r)::boolean AS created;

-- name: UpsertAPIRelease :one
-- POST /v1/releases: creates the release (source 'api') or adds what CI
-- knows to it. Empty commit, previous_commit and url leave the stored values;
-- a CI report is the authority on the head commit, so a non-empty commit
-- replaces one found in the data.
INSERT INTO releases (
    project_id, app_id, version, semver_major, semver_minor, semver_patch,
    semver_prerelease, semver_build, commit, previous_commit, url, first_seen, last_seen, source
)
VALUES (
    @project_id, sqlc.narg(app_id)::uuid, @version, sqlc.narg(semver_major)::bigint,
    sqlc.narg(semver_minor)::bigint, sqlc.narg(semver_patch)::bigint,
    @semver_prerelease, @semver_build, @commit, @previous_commit, @url, @seen_at, @seen_at, 'api'
)
ON CONFLICT ON CONSTRAINT releases_identity DO UPDATE SET
    commit          = CASE WHEN EXCLUDED.commit = '' THEN releases.commit ELSE EXCLUDED.commit END,
    previous_commit = CASE WHEN EXCLUDED.previous_commit = '' THEN releases.previous_commit ELSE EXCLUDED.previous_commit END,
    url             = CASE WHEN EXCLUDED.url = '' THEN releases.url ELSE EXCLUDED.url END,
    first_seen      = LEAST(releases.first_seen, EXCLUDED.first_seen),
    updated_at      = now()
RETURNING id, project_id, app_id, version, commit, previous_commit, commit_count, url, first_seen, last_seen, source, (xmax = 0)::boolean AS created;

-- name: UpsertReleaseCommit :exec
-- One commit of a release as CI sent it; a commit sent again replaces its
-- details.
INSERT INTO release_commits (release_id, sha, position, repository, message, author_name, author_email, committed_at, files)
VALUES (@release_id, @sha, @position, @repository, @message, @author_name, @author_email, sqlc.narg(committed_at)::timestamptz, @files)
ON CONFLICT (release_id, sha) DO UPDATE SET
    position     = EXCLUDED.position,
    repository   = EXCLUDED.repository,
    message      = EXCLUDED.message,
    author_name  = EXCLUDED.author_name,
    author_email = EXCLUDED.author_email,
    committed_at = EXCLUDED.committed_at,
    files        = EXCLUDED.files;

-- name: RefreshReleaseCommitCount :one
-- Stores how many commits the release has after a CI report.
UPDATE releases SET commit_count = (SELECT count(*) FROM release_commits c WHERE c.release_id = releases.id), updated_at = now()
WHERE id = @id
RETURNING commit_count;

-- name: ListReleaseHeads :many
-- The releases of an app (null: the project-wide ones) with a known head
-- commit, newest first, for GET /v1/releases/latest. A non-empty environment
-- keeps the releases seen or deployed there.
SELECT r.id, r.version, r.commit, r.first_seen, r.semver_major, r.semver_minor, r.semver_patch, r.semver_prerelease
FROM releases r
WHERE r.project_id = @project_id
  AND r.app_id IS NOT DISTINCT FROM sqlc.narg(app_id)::uuid
  AND r.commit <> ''
  AND (@environment::text = '' OR EXISTS (
      SELECT 1 FROM release_environments e WHERE e.release_id = r.id AND e.environment = @environment::text
  ))
ORDER BY r.first_seen DESC, r.id
LIMIT 500;

-- name: GetProjectReleaseOrdering :one
SELECT release_ordering FROM projects WHERE id = @id;

-- name: ListAdoptionCandidates :many
-- The release environments the adoption job stages: releases of an app seen
-- in the environment since @since.
SELECT r.project_id, r.app_id::uuid AS app_id, r.version, e.release_id, e.environment, e.stage, e.adoption,
       e.adopted_at, e.replaced_at
FROM release_environments e
JOIN releases r ON r.id = e.release_id
WHERE e.last_seen >= @since AND r.app_id IS NOT NULL
ORDER BY r.project_id, r.app_id, e.environment;

-- name: CountLiveInstancesByRelease :many
-- The instances of the apps that heartbeat since @since and have not ended,
-- per app, environment and release ('' when the SDK reports none).
SELECT app_id, environment, release, count(*)::int AS instances
FROM app_instances
WHERE app_id = ANY(@app_ids::uuid[]) AND last_seen_at >= @since AND ended_at IS NULL
GROUP BY app_id, environment, release;

-- name: SetReleaseStage :exec
UPDATE release_environments
SET stage = @stage, adoption = @adoption, adopted_at = sqlc.narg(adopted_at)::timestamptz,
    replaced_at = sqlc.narg(replaced_at)::timestamptz
WHERE release_id = @release_id AND environment = @environment;

-- name: ListProjectReleases :many
-- Every release of the project matching the filters (at most 5000), for the
-- Releases list to order and page. app, environment, q (a substring of the
-- version, any case) and stage (in that environment, or in any) are
-- optional.
SELECT r.id, r.app_id, r.version, r.semver_major, r.semver_minor, r.semver_patch, r.semver_prerelease, r.semver_build,
       r.commit, r.previous_commit, r.commit_count, r.url, r.first_seen, r.last_seen, r.source
FROM releases r
WHERE r.project_id = @project_id
  AND (sqlc.narg(app_id)::uuid IS NULL OR r.app_id = sqlc.narg(app_id)::uuid)
  AND (@q::text = '' OR strpos(lower(r.version), lower(@q::text)) > 0)
  AND (
      (@environment::text = '' AND @stage::text = '')
      OR EXISTS (
          SELECT 1 FROM release_environments e
          WHERE e.release_id = r.id
            AND (@environment::text = '' OR e.environment = @environment::text)
            AND (@stage::text = '' OR e.stage = @stage::text)
      )
  )
ORDER BY r.first_seen DESC, r.id
LIMIT 5000;

-- name: ListReleaseEnvironments :many
SELECT release_id, environment, first_seen, last_seen, first_deploy_at, adopted_at, replaced_at, stage, adoption,
       health, checked_at, incident_id
FROM release_environments
WHERE release_id = ANY(@release_ids::uuid[])
ORDER BY release_id, environment;

-- name: GetRelease :one
SELECT r.id, r.app_id, r.version, r.semver_major, r.semver_minor, r.semver_patch, r.semver_prerelease, r.semver_build,
       r.commit, r.previous_commit, r.commit_count, r.url, r.first_seen, r.last_seen, r.source
FROM releases r
WHERE r.id = @id AND r.project_id = @project_id;

-- name: ListAppReleasesInEnvironment :many
-- The releases of an app (null: project-wide) seen or deployed in an
-- environment, with their first seen there, to find the previous release.
SELECT r.id, r.version, r.semver_major, r.semver_minor, r.semver_patch, r.semver_prerelease, r.semver_build,
       e.first_seen, e.last_seen
FROM releases r
JOIN release_environments e ON e.release_id = r.id AND e.environment = @environment::text
WHERE r.project_id = @project_id AND r.app_id IS NOT DISTINCT FROM sqlc.narg(app_id)::uuid
ORDER BY e.first_seen DESC, r.id
LIMIT 5000;

-- name: ListReleaseCommits :many
-- A release's commits in the order CI sent them, after position @after.
SELECT sha, position, repository, message, author_name, author_email, committed_at, files
FROM release_commits
WHERE release_id = @release_id AND position > @after_position::int
ORDER BY position, sha
LIMIT @row_limit;

-- name: PurgeProjectReleases :execrows
-- Deletes a purged project's releases; their environments and commits
-- cascade.
DELETE FROM releases WHERE project_id = @project_id;
