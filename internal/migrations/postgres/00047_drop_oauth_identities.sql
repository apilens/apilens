-- Drops the Google and GitHub sign-in identities (00006_oauth_identities.sql).
-- Social sign-in is gone from the product: the ways in are an emailed code, a
-- passkey and organization SSO. Nothing has read or written this table since
-- the endpoints were removed.
--
-- The Down migration restores the table and its index, not its rows: this
-- drop destroys every linked provider account. A deployment that still has
-- users whose only way in was Google or GitHub must get them onto an emailed
-- code before this runs — their email is already on `users`, so the code path
-- works, but nobody is told to use it.

-- +goose Up
DROP TABLE IF EXISTS oauth_identities;

-- +goose Down
CREATE TABLE IF NOT EXISTS oauth_identities (
    id             uuid PRIMARY KEY,
    user_id        uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    provider       text        NOT NULL CHECK (provider IN ('google', 'github')),
    subject        text        NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
    email          citext      CHECK (email IS NULL OR length(email) BETWEEN 3 AND 320),
    profile        jsonb       NOT NULL DEFAULT '{}',
    created_at     timestamptz NOT NULL DEFAULT now(),
    last_login_at  timestamptz,
    UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS oauth_identities_user
    ON oauth_identities (user_id);
