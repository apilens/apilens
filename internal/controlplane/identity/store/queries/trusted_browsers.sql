-- name: CreateTrustedBrowser :one
-- Trusts a browser to skip the second factor of user until expires_at. Only
-- identity reads or writes trusted_browsers (ADR 0005); token_hash is the
-- SHA-256 of the cookie's token, never the token itself. Fails with a
-- foreign key violation when the user's 2FA is not on (no user_totp row).
INSERT INTO trusted_browsers (id, user_id, token_hash, created_at, expires_at, ip, user_agent)
VALUES (@id, @user_id, @token_hash, @created_at, @expires_at, sqlc.narg('ip'), @user_agent)
RETURNING *;

-- name: UseTrustedBrowser :one
-- The user's unexpired trusted browser with this token hash, its use
-- recorded. Returns pgx.ErrNoRows for an unknown, expired or other user's
-- token.
UPDATE trusted_browsers
SET last_used_at = @now::timestamptz
WHERE user_id = @user_id AND token_hash = @token_hash AND expires_at > @now::timestamptz
RETURNING *;

-- name: DeleteTrustedBrowsersForUser :execrows
-- Forgets every browser a user trusted (sign out everywhere).
DELETE FROM trusted_browsers
WHERE user_id = @user_id;

-- name: DeleteExpiredTrustedBrowsersForUser :execrows
-- Drops a user's trust that ran out before now (the lookup ignores it
-- anyway), each time they trust another browser, so rows do not pile up.
DELETE FROM trusted_browsers
WHERE user_id = @user_id AND expires_at <= @now::timestamptz;
