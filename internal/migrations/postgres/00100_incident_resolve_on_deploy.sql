-- Resolve when the fix deploys (Incidents v2): a person asks an unresolved
-- Incident to resolve itself when the next deploy of one of its apps lands in
-- its environment. resolve_on_deploy_since is when they asked: a deploy
-- counts once its time (reported_at, else first_seen) is after it. NULL while
-- nobody asked; resolving or reopening the Incident clears it.

-- +goose Up
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS resolve_on_deploy_since timestamptz;

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS resolve_on_deploy_since;
