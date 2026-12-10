-- When the welcome email went to a user (email task M10). It is sent once,
-- after the user creates their first organization; setting this in the same
-- transaction makes "once" hold under concurrent creates. Users who already
-- belong to an organization are marked as welcomed, so creating another
-- organization after this migration sends them nothing.

-- +goose Up
ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_sent_at timestamptz;
UPDATE users u SET welcome_sent_at = u.created_at
WHERE u.welcome_sent_at IS NULL
  AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id);

-- +goose Down
ALTER TABLE users DROP COLUMN IF EXISTS welcome_sent_at;
