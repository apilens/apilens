-- Repository connection (Incidents v2, ticket 18). An install creates its own
-- GitHub App through GitHub's manifest flow (an instance admin), and each
-- organization connects it by installing the App on selected repositories.
--
--   github_apps                one row at most: the install's own GitHub App
--   repository_connections     organizations 1 ── 0..1 connection
--   apps.connected_repository  "owner/name" picked from the connection;
--                              replaces the template URL for the app's links
--
-- private_key_enc and webhook_secret_enc are sealed with the identity
-- key-encryption key and never leave the server. status is flipped to
-- 'broken' when GitHub no longer honours the installation.

-- +goose Up
CREATE TABLE IF NOT EXISTS github_apps (
    singleton          boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    base_url           text        NOT NULL CHECK (length(base_url) > 0),
    app_id             bigint      NOT NULL,
    slug               text        NOT NULL,
    html_url           text        NOT NULL,
    private_key_enc    bytea       NOT NULL CHECK (length(private_key_enc) > 0),
    webhook_secret_enc bytea       NOT NULL CHECK (length(webhook_secret_enc) > 0),
    created_by         uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS repository_connections (
    org_id          uuid PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
    kind            text        NOT NULL CHECK (kind IN ('github', 'gitlab')),
    base_url        text        NOT NULL,
    installation_id bigint      NOT NULL,
    account_login   text        NOT NULL DEFAULT '',
    status          text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'broken')),
    broken_at       timestamptz,
    created_by      uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (kind, base_url, installation_id)
);

ALTER TABLE apps
    ADD COLUMN IF NOT EXISTS connected_repository text CHECK (char_length(connected_repository) BETWEEN 3 AND 512);

-- +goose Down
ALTER TABLE apps DROP COLUMN IF EXISTS connected_repository;
DROP TABLE IF EXISTS repository_connections;
DROP TABLE IF EXISTS github_apps;
