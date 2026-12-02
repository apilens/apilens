-- name: ListLlmPriceOverrides :many
-- A project's AI price overrides (plan P9.1), as the settings page lists
-- them and as every read that prices LLM calls applies them.
SELECT id, project_id, provider, model, operation, kind, discount_pct, rates, effective_from, note,
       created_by, created_at, updated_at
FROM llm_price_overrides
WHERE project_id = @project_id
ORDER BY provider, model, operation, effective_from;

-- name: CountLlmPriceOverrides :one
SELECT count(*) FROM llm_price_overrides WHERE project_id = @project_id;

-- name: GetLlmPriceOverride :one
SELECT id, project_id, provider, model, operation, kind, discount_pct, rates, effective_from, note,
       created_by, created_at, updated_at
FROM llm_price_overrides
WHERE id = @id AND project_id = @project_id;

-- name: CreateLlmPriceOverride :one
INSERT INTO llm_price_overrides (project_id, provider, model, operation, kind, discount_pct, rates,
                                 effective_from, note, created_by)
VALUES (@project_id, @provider, @model, @operation, @kind, sqlc.narg(discount_pct)::double precision,
        sqlc.narg(rates)::jsonb, @effective_from, @note, @created_by)
RETURNING id, project_id, provider, model, operation, kind, discount_pct, rates, effective_from, note,
          created_by, created_at, updated_at;

-- name: UpdateLlmPriceOverride :one
UPDATE llm_price_overrides
SET provider = @provider, model = @model, operation = @operation, kind = @kind,
    discount_pct = sqlc.narg(discount_pct)::double precision, rates = sqlc.narg(rates)::jsonb,
    effective_from = @effective_from, note = @note, updated_at = now()
WHERE id = @id AND project_id = @project_id
RETURNING id, project_id, provider, model, operation, kind, discount_pct, rates, effective_from, note,
          created_by, created_at, updated_at;

-- name: DeleteLlmPriceOverride :execrows
DELETE FROM llm_price_overrides WHERE id = @id AND project_id = @project_id;

-- name: LockLlmPriceOverrides :exec
-- Serialises a project's override writes for the rest of the transaction,
-- so two concurrent creates cannot both pass the 200 cap.
SELECT pg_advisory_xact_lock(hashtextextended(@lock_key::text, 0));
