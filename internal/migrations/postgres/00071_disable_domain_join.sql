-- Turns verified-domain join off everywhere. The feature is gone from the code
-- (no /users/me/joinable-orgs, no POST /orgs/{slug}/join), so this column no
-- longer decides anything; it is cleared so that nothing can read a stale true
-- if the flag is ever wired up again, and so the data matches the product.
--
-- allowed_domains is deliberately left alone: SSO reads it, and an organization
-- claiming a domain is still meaningful. It simply no longer admits anybody.
--
-- The column itself stays until the next release drops it, so a rollback to the
-- previous binary still finds the schema it expects. The Down migration cannot
-- restore which organizations had it on — that is the point of the change.

-- +goose Up
UPDATE organizations SET domain_join = false WHERE domain_join;
ALTER TABLE organizations ALTER COLUMN domain_join SET DEFAULT false;

-- +goose Down
SELECT 1;
