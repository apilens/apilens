-- name: CreateOrganization :one
-- The caller adds the creator's owner membership in the same transaction.
INSERT INTO organizations (id, slug, name, created_by)
VALUES (@id, @slug, @name, sqlc.narg(created_by))
RETURNING *;

-- name: OrganizationSlugTaken :one
SELECT EXISTS (
    SELECT 1 FROM organizations WHERE slug = @slug AND deleted_at IS NULL
);

-- name: GetOrganizationBySlug :one
SELECT * FROM organizations
WHERE slug = @slug AND deleted_at IS NULL;

-- name: LockOrganization :one
-- Row-locks an active organization for the rest of the transaction.
-- Membership writes that could remove the last owner take this lock first,
-- then check CountOrgOwners (the last-owner rule lives in the service layer).
SELECT id FROM organizations
WHERE id = @id AND deleted_at IS NULL
FOR UPDATE;

-- name: UpdateOrganization :one
-- NULL arguments leave the column unchanged. allowed_domains must be
-- lower-case (checked by the table).
UPDATE organizations
SET name            = coalesce(sqlc.narg(name), name),
    allowed_domains = coalesce(sqlc.narg(allowed_domains)::text[], allowed_domains),
    domain_join     = coalesce(sqlc.narg(domain_join), domain_join),
    require_two_factor = coalesce(sqlc.narg(require_two_factor), require_two_factor)
WHERE id = @id AND deleted_at IS NULL
RETURNING *;

-- name: SoftDeleteOrganization :execrows
UPDATE organizations SET deleted_at = now()
WHERE id = @id AND deleted_at IS NULL;

-- name: ListUserOrganizations :many
-- The active organizations a user belongs to, with their role.
SELECT o.id, o.slug, o.name, o.created_at, m.role, o.require_two_factor
FROM memberships m
JOIN organizations o ON o.id = m.org_id
WHERE m.user_id = @user_id AND o.deleted_at IS NULL
ORDER BY o.name, o.slug;

-- name: TakenOrganizationSlugs :many
-- Which of the given slugs active organizations already use.
SELECT slug FROM organizations
WHERE slug = ANY(@slugs::text[]) AND deleted_at IS NULL;

-- name: ListUserOrganizationsWithCounts :many
-- The active organizations a user belongs to, with their role and the
-- number of active projects and (non-deleted) members of each.
SELECT o.id, o.slug, o.name, o.created_at, m.role,
       (SELECT count(*) FROM projects p
        WHERE p.org_id = o.id AND p.deleted_at IS NULL)::bigint AS project_count,
       (SELECT count(*) FROM memberships mm
        JOIN users u ON u.id = mm.user_id
        WHERE mm.org_id = o.id AND u.deleted_at IS NULL)::bigint AS member_count
FROM memberships m
JOIN organizations o ON o.id = m.org_id
WHERE m.user_id = @user_id AND o.deleted_at IS NULL
ORDER BY o.name, o.slug;

-- name: GetMemberOrganization :one
-- An active organization by slug together with the user's role in it; no
-- row when the organization does not exist or the user is not a member.
SELECT o.id, o.slug, o.name, o.created_at, o.allowed_domains, o.domain_join, m.role, o.require_two_factor
FROM organizations o
JOIN memberships m ON m.org_id = o.id AND m.user_id = @user_id
WHERE o.slug = @slug AND o.deleted_at IS NULL;

-- name: LockMemberOrganization :one
-- GetMemberOrganization, row-locking the organization (not the membership)
-- for the rest of the transaction.
SELECT o.id, o.slug, o.name, o.created_at, o.allowed_domains, o.domain_join, m.role, o.require_two_factor
FROM organizations o
JOIN memberships m ON m.org_id = o.id AND m.user_id = @user_id
WHERE o.slug = @slug AND o.deleted_at IS NULL
FOR UPDATE OF o;

-- name: LockOrganizationBySlug :one
-- An active organization by slug, row-locked for the rest of the
-- transaction.
SELECT * FROM organizations
WHERE slug = @slug AND deleted_at IS NULL
FOR UPDATE;

-- name: GetUserEmail :one
-- The email of an active user and when it was verified (NULL when not).
SELECT email::text AS email, email_verified_at FROM users
WHERE id = @id AND deleted_at IS NULL;

-- name: OrganizationOwningDomain :one
-- The active organization other than @org_id that has verified a domain
-- (lower-case, no "@") by DNS. Another organization merely listing it does
-- not count. Returns pgx.ErrNoRows when nobody else owns it.
SELECT o.id FROM organizations o
JOIN org_domain_verifications v ON v.org_id = o.id
WHERE v.domain = @domain::text
  AND v.verified_at IS NOT NULL
  AND o.deleted_at IS NULL
  AND o.id <> @org_id
LIMIT 1;

-- name: OrganizationHasMemberAtDomain :one
-- Whether the active organization slug has a member whose verified email is
-- at @domain (lower-case, no "@"): a colleague of someone at that domain.
SELECT EXISTS (
    SELECT 1 FROM organizations o
    JOIN memberships m ON m.org_id = o.id
    JOIN users u ON u.id = m.user_id
    WHERE o.slug = @slug AND o.deleted_at IS NULL
      AND u.deleted_at IS NULL AND u.email_verified_at IS NOT NULL
      AND lower(split_part(u.email::text, '@', 2)) = @domain::text
);

-- name: GetRestorableOrganization :one
-- The organization slug that @user_id owns and deleted after @deleted_after,
-- most recent first, while none of its projects has started purging, so it
-- can still be brought back whole.
SELECT o.id, o.slug, o.name, o.created_at, o.deleted_at
FROM organizations o
JOIN memberships m ON m.org_id = o.id AND m.user_id = @user_id AND m.role = 'owner'
WHERE o.slug = @slug AND o.deleted_at IS NOT NULL AND o.deleted_at > @deleted_after::timestamptz
  AND NOT EXISTS (
      SELECT 1 FROM project_purges pp JOIN projects p ON p.id = pp.project_id
      WHERE p.org_id = o.id)
ORDER BY o.deleted_at DESC
LIMIT 1;

-- name: RestoreOrganization :execrows
UPDATE organizations SET deleted_at = NULL
WHERE id = @id AND deleted_at IS NOT NULL;

-- name: ListOrgMembershipRoles :many
-- Every membership of an organization, deleted or not (restore re-emits
-- them all).
SELECT user_id, role FROM memberships
WHERE org_id = @org_id
ORDER BY created_at, user_id;

-- name: ListMembersWithoutSecondFactor :many
-- The active members of an organization with no second factor (a
-- confirmed authenticator app or a passkey), the ones its two-factor rule
-- will stop at sign-in.
SELECT u.id, u.email::text AS email
FROM memberships m
JOIN users u ON u.id = m.user_id
WHERE m.org_id = @org_id
  AND u.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.confirmed_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM passkey_credentials p WHERE p.user_id = u.id)
ORDER BY u.email;

-- name: ClaimWelcomeEmail :one
-- Marks user as welcomed and returns their address and name, or no row when
-- they already were (or are deleted): the welcome email goes out once.
UPDATE users SET welcome_sent_at = now()
WHERE id = @id AND welcome_sent_at IS NULL AND deleted_at IS NULL
RETURNING email::text AS email, name;
