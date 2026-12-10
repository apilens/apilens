-- Replacing the authenticator app without turning two-factor off: a second,
-- pending secret beside the confirmed one (user_totp.pending_secret_enc,
-- ciphertext under the identity key-encryption key like secret_enc). The
-- first valid code from the new app swaps it in as secret_enc and clears it,
-- so the old app stops working at that moment; until then sign-in keeps
-- using secret_enc. Backup codes are untouched. pending_created_at is when
-- the replacement was started; both are NULL when none is under way.

-- +goose Up
ALTER TABLE user_totp
    ADD COLUMN IF NOT EXISTS pending_secret_enc bytea CHECK (length(pending_secret_enc) > 0),
    ADD COLUMN IF NOT EXISTS pending_created_at timestamptz,
    ADD CONSTRAINT user_totp_pending_complete CHECK ((pending_secret_enc IS NULL) = (pending_created_at IS NULL)),
    -- Only a confirmed secret can be replaced.
    ADD CONSTRAINT user_totp_pending_confirmed CHECK (pending_secret_enc IS NULL OR confirmed_at IS NOT NULL);

-- +goose Down
ALTER TABLE user_totp
    DROP CONSTRAINT IF EXISTS user_totp_pending_confirmed,
    DROP CONSTRAINT IF EXISTS user_totp_pending_complete,
    DROP COLUMN IF EXISTS pending_created_at,
    DROP COLUMN IF EXISTS pending_secret_enc;
