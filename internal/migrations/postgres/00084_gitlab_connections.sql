-- GitLab Repository connection (Incidents v2, ticket 20). An organization
-- admin connects GitLab through an OAuth application they register on
-- GitLab.com or a self-managed instance; its tokens refresh.
--
--   gitlab_credentials  org 1 ── 0..1: the OAuth application's id, secret and
--                       registered redirect URI, and its current access and
--                       refresh tokens; the secret and tokens are sealed with
--                       the identity key-encryption key
--
-- A GitLab connection has no installation, so the uniqueness of
-- (kind, base_url, installation_id) now holds for GitHub only.

-- +goose Up
ALTER TABLE repository_connections DROP CONSTRAINT IF EXISTS repository_connections_kind_base_url_installation_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS repository_connections_github_installation
    ON repository_connections (kind, base_url, installation_id) WHERE kind = 'github';

CREATE TABLE IF NOT EXISTS gitlab_credentials (
    org_id            uuid PRIMARY KEY REFERENCES repository_connections (org_id) ON DELETE CASCADE,
    application_id    text        NOT NULL CHECK (length(application_id) > 0),
    redirect_uri      text        NOT NULL CHECK (length(redirect_uri) > 0),
    client_secret_enc bytea       NOT NULL CHECK (length(client_secret_enc) > 0),
    access_token_enc  bytea       NOT NULL CHECK (length(access_token_enc) > 0),
    refresh_token_enc bytea       NOT NULL CHECK (length(refresh_token_enc) > 0),
    expires_at        timestamptz NOT NULL,
    refreshed_at      timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE IF EXISTS gitlab_credentials;
DELETE FROM repository_connections WHERE kind = 'gitlab';
DROP INDEX IF EXISTS repository_connections_github_installation;
ALTER TABLE repository_connections ADD CONSTRAINT repository_connections_kind_base_url_installation_id_key UNIQUE (kind, base_url, installation_id);
