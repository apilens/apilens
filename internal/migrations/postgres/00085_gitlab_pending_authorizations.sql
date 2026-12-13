-- GitLab authorizations in progress (Incidents v2, ticket 20). Between an
-- organization admin entering their OAuth application and GitLab sending
-- them back, the application's id, secret and redirect URI wait here, so the
-- authorize URL's state carries only an opaque random id.
--
--   gitlab_pending_authorizations  one row per authorize URL issued; the
--                                  secret is sealed with the identity
--                                  key-encryption key; a row is used once
--                                  and lapses after an hour

-- +goose Up
CREATE TABLE IF NOT EXISTS gitlab_pending_authorizations (
    id                text PRIMARY KEY CHECK (length(id) > 0),
    org_id            uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    user_id           uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    base_url          text        NOT NULL CHECK (length(base_url) > 0),
    application_id    text        NOT NULL CHECK (length(application_id) > 0),
    redirect_uri      text        NOT NULL CHECK (length(redirect_uri) > 0),
    client_secret_enc bytea       NOT NULL CHECK (length(client_secret_enc) > 0),
    expires_at        timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS gitlab_pending_authorizations_expiry ON gitlab_pending_authorizations (expires_at);

-- +goose Down
DROP TABLE IF EXISTS gitlab_pending_authorizations;
