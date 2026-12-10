-- name: OrgsRequiringTwoFactorForUser :many
-- The active organizations user belongs to that require two-factor
-- authentication (organizations.require_two_factor), by name.
SELECT o.id, o.slug, o.name
FROM memberships m
JOIN organizations o ON o.id = m.org_id
WHERE m.user_id = @user_id AND o.require_two_factor AND o.deleted_at IS NULL
ORDER BY o.name, o.slug;

-- name: CountSecondFactorsForUser :one
-- The second factors of a user: a confirmed authenticator app (0 or 1) and their
-- passkeys.
SELECT
    (SELECT count(*) FROM user_totp t WHERE t.user_id = @user_id AND t.confirmed_at IS NOT NULL)::int AS totp,
    (SELECT count(*) FROM passkey_credentials p WHERE p.user_id = @user_id)::int AS passkeys;

-- name: LockSecondFactors :exec
-- Serialises changes to the second factors of a user (turning the
-- authenticator app off, removing a passkey) until the transaction ends, so
-- two concurrent removals cannot both count the other factor as left.
-- lock_id is derived from the user id (twofactor.Policy.LockFactors).
SELECT pg_advisory_xact_lock(@lock_id::bigint);
