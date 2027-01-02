-- name: GetOrgSSOConnection :one
-- An organization's OIDC connection, for the SSO start and callback. Only
-- identity and the api role touch org_sso_connections (ADR 0005);
-- client_secret_enc is ciphertext, decrypt it with the identity
-- key-encryption key. Returns pgx.ErrNoRows when the organization has no
-- connection.
SELECT * FROM org_sso_connections
WHERE org_id = @org_id;

-- name: GetOrgSSOConnectionForDomain :one
-- The connection of an active organization that lists an email domain
-- (lower-case, no "@") and has verified it by DNS, for the SSO lookup at
-- sign-in; a domain only claimed is ignored (migration 00093). An enforcing
-- connection wins over non-enforcing ones; the service layer keeps a domain
-- enforced by at most one organization. Returns pgx.ErrNoRows when no
-- organization uses SSO for the domain.
SELECT c.* FROM org_sso_connections c
JOIN organizations o ON o.id = c.org_id
WHERE c.domains @> ARRAY[@domain::text]
  AND o.deleted_at IS NULL
  AND EXISTS (
      SELECT 1 FROM org_domain_verifications v
      WHERE v.org_id = c.org_id AND v.domain = @domain::text AND v.verified_at IS NOT NULL)
ORDER BY c.enforce DESC, c.created_at, c.org_id
LIMIT 1;

-- name: TouchOrgSSOLastLogin :exec
-- Records a successful sign-in through an organization's connection.
UPDATE org_sso_connections
SET last_login_at = now()
WHERE org_id = @org_id;

-- name: LookupOrgSSOForDomain :one
-- What the public SSO lookup at sign-in may reveal about the active
-- organization that uses SSO for an email domain (lower-case, no "@") it has
-- verified by DNS: its slug (for the start URL), display name and whether SSO
-- is enforced. Same
-- precedence as GetOrgSSOConnectionForDomain. Returns pgx.ErrNoRows when no
-- organization uses SSO for the domain.
SELECT o.slug, o.name, c.enforce FROM org_sso_connections c
JOIN organizations o ON o.id = c.org_id
WHERE c.domains @> ARRAY[@domain::text]
  AND o.deleted_at IS NULL
  AND EXISTS (
      SELECT 1 FROM org_domain_verifications v
      WHERE v.org_id = c.org_id AND v.domain = @domain::text AND v.verified_at IS NOT NULL)
ORDER BY c.enforce DESC, c.created_at, c.org_id
LIMIT 1;

-- name: GetOrgSSOConnectionBySlug :one
-- The OIDC connection of the active organization slug with the
-- organization's display name, for the SSO start and callback
-- (/auth/sso/{org}/…). client_secret_enc is ciphertext, decrypt it with the
-- identity key-encryption key. Returns pgx.ErrNoRows when there is no such
-- active organization or it has no connection. verified_domains are the
-- connection's domains the organization has verified by DNS: the only ones
-- the callback accepts an address at.
SELECT c.*, o.slug, o.name AS org_name,
       ARRAY(
           SELECT v.domain FROM org_domain_verifications v
           WHERE v.org_id = c.org_id AND v.verified_at IS NOT NULL
             AND v.domain = ANY (c.domains)
           ORDER BY v.domain)::text[] AS verified_domains
FROM org_sso_connections c
JOIN organizations o ON o.id = c.org_id
WHERE o.slug = @slug
  AND o.deleted_at IS NULL;

-- name: AnySSOConnection :one
-- Whether any active organization has an SSO connection, so the sign-in
-- page shows its SSO button.
SELECT EXISTS (
    SELECT 1 FROM org_sso_connections c
    JOIN organizations o ON o.id = c.org_id
    WHERE o.deleted_at IS NULL
);

-- name: IsOrgMember :one
-- Whether user is a member of the organization, for the SSO sign-in of an
-- existing account.
SELECT EXISTS (
    SELECT 1 FROM memberships
    WHERE org_id = @org_id AND user_id = @user_id
) AS member;
