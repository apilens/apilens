-- Trusted browsers (Figma T12, decision D4): after a correct second factor,
-- someone can ask APILens to skip that step on this browser for 30 days.
-- Owned by the identity module (internal/identity); only identity reads or
-- writes this table (ADR 0005).
--
--   user_totp 1 ──< trusted_browsers.user_id
--
-- The browser keeps a random token in an httpOnly cookie; token_hash is its
-- SHA-256, never the token itself. A row trusts its browser until
-- expires_at. Trust hangs off the two-factor enrollment, not the user: turning
-- 2FA off and account recovery both delete the user_totp row, and the
-- cascade drops every trusted browser with it. "Sign out everywhere" deletes
-- them explicitly.

-- +goose Up
CREATE TABLE IF NOT EXISTS trusted_browsers (
    id            uuid PRIMARY KEY,
    user_id       uuid        NOT NULL REFERENCES user_totp (user_id) ON DELETE CASCADE,
    token_hash    text        NOT NULL UNIQUE CHECK (length(token_hash) > 0),
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    last_used_at  timestamptz,
    ip            inet,
    user_agent    text        NOT NULL DEFAULT '',
    CHECK (expires_at > created_at)
);
-- A user's trusted browsers (sign out everywhere); backs the ON DELETE
-- CASCADE from user_totp.
CREATE INDEX IF NOT EXISTS trusted_browsers_user ON trusted_browsers (user_id);

-- +goose Down
DROP TABLE IF EXISTS trusted_browsers;
