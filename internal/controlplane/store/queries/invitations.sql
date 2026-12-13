-- token_hash is the SHA-256 of the emailed token, never the token itself.
-- An invitation is pending while accepted_at IS NULL AND revoked_at IS NULL.

-- name: CreateInvitation :one
-- Fails on invitations_org_email_pending if the address already has a
-- pending invitation to the organization.
INSERT INTO invitations (id, org_id, email, role, token_hash, invited_by, expires_at)
VALUES (@id, @org_id, @email, @role, @token_hash, sqlc.narg(invited_by), @expires_at)
RETURNING *;

-- name: GetInvitation :one
SELECT * FROM invitations
WHERE id = @id AND org_id = @org_id;

-- name: GetInvitationByTokenHash :one
-- Returns the row whatever its state, with its organization (deleted ones
-- too, with org_deleted_at set), so the caller can tell a pending invitation
-- from an accepted, revoked or expired one, or one whose organization is
-- gone.
SELECT i.id, i.org_id, i.email, i.role, i.invited_by, i.created_at, i.expires_at,
       i.accepted_at, i.revoked_at, i.resent_at, o.slug AS org_slug, o.name AS org_name,
       o.deleted_at AS org_deleted_at
FROM invitations i
JOIN organizations o ON o.id = i.org_id
WHERE i.token_hash = @token_hash;

-- name: SaveReplacedInvitationToken :exec
-- Keeps the current token hash of a pending invitation before a resend
-- rotates it, so the old link can say a newer one was sent.
INSERT INTO invitation_replaced_tokens (token_hash, invitation_id)
SELECT token_hash, id FROM invitations
WHERE id = @id AND org_id = @org_id
  AND accepted_at IS NULL AND revoked_at IS NULL
ON CONFLICT (token_hash) DO NOTHING;

-- name: GetInvitationByReplacedToken :one
-- The invitation whose earlier token (rotated by a resend) hashes to
-- @token_hash, as GetInvitationByTokenHash returns it, with when the token
-- was replaced.
SELECT i.id, i.org_id, i.email, i.role, i.invited_by, i.created_at, i.expires_at,
       i.accepted_at, i.revoked_at, i.resent_at, o.slug AS org_slug, o.name AS org_name,
       o.deleted_at AS org_deleted_at, r.replaced_at
FROM invitation_replaced_tokens r
JOIN invitations i ON i.id = r.invitation_id
JOIN organizations o ON o.id = i.org_id
WHERE r.token_hash = @token_hash;

-- name: GetNewerInvitation :one
-- The newest invitation to the same address and organization created after
-- @created_at (one that replaced a revoked invitation), whatever its state.
SELECT id, created_at, expires_at, accepted_at, revoked_at, invited_by FROM invitations
WHERE org_id = @org_id AND email = @email AND created_at > @created_at
ORDER BY created_at DESC
LIMIT 1;

-- name: ListPendingInvitations :many
SELECT * FROM invitations
WHERE org_id = @org_id AND accepted_at IS NULL AND revoked_at IS NULL
ORDER BY created_at DESC;

-- name: ResendInvitation :one
-- Rotates the token and extends the expiry of a pending invitation. With
-- sent_before set, only an invitation last sent (created or resent) at or
-- before it is resent, so concurrent resends respect a cooldown.
UPDATE invitations
SET token_hash = @token_hash,
    expires_at = @expires_at,
    resent_at  = now()
WHERE id = @id AND org_id = @org_id
  AND accepted_at IS NULL AND revoked_at IS NULL
  AND (sqlc.narg(sent_before)::timestamptz IS NULL
       OR coalesce(resent_at, created_at) <= sqlc.narg(sent_before)::timestamptz)
RETURNING *;

-- name: ListPendingInvitationsWithInviter :many
-- ListPendingInvitations with the inviting user's email and name (NULL when
-- the inviter's account is gone).
SELECT i.id, i.email, i.role, i.invited_by, i.created_at, i.expires_at, i.resent_at,
       u.email AS inviter_email, u.name AS inviter_name
FROM invitations i
LEFT JOIN users u ON u.id = i.invited_by AND u.deleted_at IS NULL
WHERE i.org_id = @org_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
ORDER BY i.created_at DESC, i.email;

-- name: RevokePendingInvitationByEmail :execrows
-- Revokes the address's pending invitation to the organization, if any, so
-- a new one can replace it.
UPDATE invitations SET revoked_at = now()
WHERE org_id = @org_id AND email = @email
  AND accepted_at IS NULL AND revoked_at IS NULL;

-- name: RevokeInvitation :one
UPDATE invitations SET revoked_at = now()
WHERE id = @id AND org_id = @org_id
  AND accepted_at IS NULL AND revoked_at IS NULL
RETURNING *;

-- name: AcceptInvitation :one
-- Marks a pending, unexpired invitation accepted; returns pgx.ErrNoRows
-- otherwise. Of two concurrent accepts only one succeeds. The caller creates
-- the membership in the same transaction.
UPDATE invitations SET accepted_at = now()
WHERE id = @id
  AND accepted_at IS NULL AND revoked_at IS NULL
  AND expires_at > now()
RETURNING *;

-- name: GetInviter :one
-- The email and name of an invitation's inviting user; no row once their
-- account is deleted. team_emails is their preference for the "someone
-- joined" email, on unless turned off.
SELECT email, name,
       (COALESCE(preferences->>'team_emails', 'true') <> 'false')::bool AS team_emails
FROM users
WHERE id = @id AND deleted_at IS NULL;

-- name: ListPendingInvitationsForEmail :many
-- The pending, unexpired invitations to an address (any letter case), newest
-- first, with the organization and the inviting user's name and email (NULL
-- when the inviter's account is gone).
SELECT i.id, i.role, i.expires_at, o.slug AS org_slug, o.name AS org_name,
       u.name AS inviter_name, u.email AS inviter_email
FROM invitations i
JOIN organizations o ON o.id = i.org_id AND o.deleted_at IS NULL
LEFT JOIN users u ON u.id = i.invited_by AND u.deleted_at IS NULL
WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
  AND lower(i.email) = lower(@email)
ORDER BY i.created_at DESC, i.id;

-- name: GetInvitationByID :one
-- As GetInvitationByTokenHash, by id.
SELECT i.id, i.org_id, i.email, i.role, i.invited_by, i.created_at, i.expires_at,
       i.accepted_at, i.revoked_at, i.resent_at, o.slug AS org_slug, o.name AS org_name
FROM invitations i
JOIN organizations o ON o.id = i.org_id
WHERE i.id = @id AND o.deleted_at IS NULL;

-- name: CloseMemberInvitations :execrows
-- Marks accepted the pending invitations to @user_id's verified address
-- from organizations they already belong to (they joined some other way),
-- optionally only @org_id's, so the links say "You're already in".
UPDATE invitations i SET accepted_at = now()
FROM memberships m
JOIN users u ON u.id = m.user_id
WHERE m.user_id = @user_id AND i.org_id = m.org_id
  AND (sqlc.narg(org_id)::uuid IS NULL OR m.org_id = sqlc.narg(org_id)::uuid)
  AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
  AND i.email = u.email
  AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
