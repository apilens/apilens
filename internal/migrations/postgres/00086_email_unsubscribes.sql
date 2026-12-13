-- One-click unsubscribe from alert and incident emails (email task M09).
-- Each address of an email notification channel gets one token, created
-- the first time an alert email goes to it and reused after; the email's
-- List-Unsubscribe header and "Stop these emails" link carry it.
-- Unsubscribing sets unsubscribed_at and delivery skips the address; the
-- channel's own config (sealed) is left alone, so a project admin still
-- sees the address and the person can subscribe again from the same link.
--
--   notification_channels 1 ──< email_unsubscribes.channel_id  (cascade)

-- +goose Up
CREATE TABLE IF NOT EXISTS email_unsubscribes (
    token           text        PRIMARY KEY CHECK (length(token) >= 20),
    channel_id      uuid        NOT NULL REFERENCES notification_channels (id) ON DELETE CASCADE,
    address         text        NOT NULL CHECK (address = lower(address)),
    created_at      timestamptz NOT NULL DEFAULT now(),
    unsubscribed_at timestamptz,
    UNIQUE (channel_id, address)
);

-- +goose Down
DROP TABLE IF EXISTS email_unsubscribes;
