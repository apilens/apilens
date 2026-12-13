-- Two-factor sign-in replay check: user_totp.last_used_step is the 30-second
-- TOTP time step (unix seconds / 30) of the last code that signed the user
-- in. A code is accepted only for a later step, so a code seen over someone's
-- shoulder, or replayed from a captured request, cannot sign in a second time
-- within its validity window (RFC 6238 section 5.2). NULL until the first
-- sign-in with a code.

-- +goose Up
ALTER TABLE user_totp ADD COLUMN IF NOT EXISTS last_used_step bigint;

-- +goose Down
ALTER TABLE user_totp DROP COLUMN IF EXISTS last_used_step;
