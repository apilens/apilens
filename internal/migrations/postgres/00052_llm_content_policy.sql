-- Whether the prompt and reply content of LLM calls may be stored (plan P8.3,
-- spec D9 and D3). Content capture is off in every SDK by default; these
-- switches let an organization or a project refuse it even when an SDK sends
-- it: the ingest edge drops the content of every call before storage unless
-- both are true. The call rows (tokens, cost, timing) are never affected.
--
--   organizations.store_llm_content  false: "never store content" for every
--                                    project of the organization (zero data
--                                    retention customers).
--   projects.store_llm_content       false: never store content for this
--                                    project (Project settings › Privacy).
--   projects.llm_content_epoch       counts the switch-offs that reached the
--                                    project (its own or its organization's):
--                                    each one deletes its stored content, and
--                                    the edge keys its "message written
--                                    recently" cache by it, so messages the
--                                    deletion removed are written again once
--                                    storing is back on.
--
-- The edge reads both with the API key (GetActiveAPIKeyByHash), so a change
-- reaches it when the key cache drops the project's keys (at once with
-- Valkey, otherwise within the key cache TTL).

-- +goose Up
ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS store_llm_content boolean NOT NULL DEFAULT true;
ALTER TABLE projects
    ADD COLUMN IF NOT EXISTS store_llm_content boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS llm_content_epoch bigint NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE projects
    DROP COLUMN IF EXISTS llm_content_epoch,
    DROP COLUMN IF EXISTS store_llm_content;
ALTER TABLE organizations
    DROP COLUMN IF EXISTS store_llm_content;
