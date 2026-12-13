-- An organization can require two-factor authentication of its members
-- (owners and admins turn it on). A member without a second factor (a
-- confirmed authenticator app or a passkey) then signs in to a restricted
-- session that can only set one up, and nobody in the organization can turn
-- 2FA off or remove their last second factor while it is required.

-- +goose Up
ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS require_two_factor boolean NOT NULL DEFAULT false;
-- The organizations requiring 2FA, for the per-user lookup at sign-in.
CREATE INDEX IF NOT EXISTS organizations_require_two_factor
    ON organizations (id) WHERE require_two_factor AND deleted_at IS NULL;

-- +goose Down
DROP INDEX IF EXISTS organizations_require_two_factor;
ALTER TABLE organizations DROP COLUMN IF EXISTS require_two_factor;
