-- name: GetLlmContentPolicy :one
-- Whether an active project, and its organization, allow storing LLM call
-- content (P8.3). The edge reads the same pair with the API key.
SELECT p.id, p.org_id, p.name, p.store_llm_content AS project_store, o.store_llm_content AS org_store,
       p.llm_content_epoch
FROM projects p
JOIN organizations o ON o.id = p.org_id
WHERE p.id = @id AND p.deleted_at IS NULL;

-- name: SetProjectLlmContent :execrows
-- Changes a project's switch; 0 rows when it already had that value or the
-- project is gone.
UPDATE projects SET store_llm_content = @store,
    llm_content_epoch = llm_content_epoch + CASE WHEN @store::bool THEN 0 ELSE 1 END
WHERE id = @id AND deleted_at IS NULL AND store_llm_content <> @store;

-- name: GetOrgLlmContent :one
-- An active organization's "never store content" switch, inverted.
SELECT id, name, store_llm_content FROM organizations
WHERE id = @id AND deleted_at IS NULL;

-- name: SetOrgLlmContent :execrows
-- Changes an organization's switch; 0 rows when it already had that value.
UPDATE organizations SET store_llm_content = @store
WHERE id = @id AND deleted_at IS NULL AND store_llm_content <> @store;

-- name: ListOrgKeyHashes :many
-- The hashes of the keys of every active project of the organization that
-- are not revoked, so an org-wide change can drop them from every verifier
-- cache.
SELECT k.key_hash FROM api_keys k
JOIN projects p ON p.id = k.project_id
WHERE p.org_id = @org_id AND p.deleted_at IS NULL AND k.revoked_at IS NULL;

-- name: BumpOrgLlmContentEpoch :many
-- Records an organization's switch-off on every one of its projects, deleted
-- ones included (they can be restored with their content), and returns them
-- to purge.
UPDATE projects SET llm_content_epoch = llm_content_epoch + 1
WHERE org_id = @org_id
RETURNING id;
