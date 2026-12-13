-- Browser keys (ADR 0019). A key with the "rum" scope is public: it ships in
-- a web page and may only send browser events for one app. It carries the
-- origins it may be used from.
--
--   allowed_origins  the origins a browser key accepts events from
--                    ("https://app.example.com", or "https://*.example.com"
--                    for every sub-domain); NULL for every other key. The
--                    ingest edge answers origin_not_allowed for any other
--                    Origin header. The list is hygiene, not authentication:
--                    a client that is not a browser can send any Origin.

-- +goose Up
ALTER TABLE api_keys
    ADD COLUMN IF NOT EXISTS allowed_origins text[]
        CHECK (allowed_origins IS NULL OR cardinality(allowed_origins) BETWEEN 1 AND 20);

-- +goose Down
ALTER TABLE api_keys
    DROP COLUMN IF EXISTS allowed_origins;
