-- name: UpsertEmailUnsubscribe :one
-- The unsubscribe token of address on channel, creating it with token the
-- first time; unsubscribed_at says whether the address opted out.
INSERT INTO email_unsubscribes (token, channel_id, address)
VALUES (@token, @channel_id, lower(@address::text))
ON CONFLICT (channel_id, address) DO UPDATE SET address = excluded.address
RETURNING token, unsubscribed_at;

-- name: GetEmailUnsubscribe :one
-- An unsubscribe token with its channel and project, for the confirmation
-- page. No row for an unknown token or a deleted project.
SELECT u.token, u.address, u.unsubscribed_at, c.name AS channel_name, p.name AS project_name
FROM email_unsubscribes u
JOIN notification_channels c ON c.id = u.channel_id
JOIN projects p ON p.id = c.project_id
WHERE u.token = @token AND p.deleted_at IS NULL;

-- name: SetEmailUnsubscribed :execrows
-- Opts the token's address out (keeping the first time) or back in.
UPDATE email_unsubscribes
SET unsubscribed_at = CASE WHEN @unsubscribed::bool THEN coalesce(unsubscribed_at, now()) END
WHERE token = @token;
