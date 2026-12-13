-- The GitHub App's OAuth client (Incidents v2, ticket 18). The App asks the
-- admin who installs it to authorize it as their GitHub user, and an
-- installation is connected only when that user can access it. The client
-- secret is sealed with the identity key-encryption key.
--
-- An App created before has no client: the instance admin deletes it on
-- GitHub and creates it again, as its client secret cannot be read back.

-- +goose Up
ALTER TABLE github_apps
    ADD COLUMN IF NOT EXISTS client_id text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS client_secret_enc bytea;

-- +goose Down
ALTER TABLE github_apps
    DROP COLUMN IF EXISTS client_secret_enc,
    DROP COLUMN IF EXISTS client_id;
