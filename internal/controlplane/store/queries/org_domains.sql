-- name: ListOrgDomainVerifications :many
-- The ownership proofs of an organization's listed domains (see migration
-- 00092), by domain.
SELECT * FROM org_domain_verifications
WHERE org_id = @org_id
ORDER BY domain;

-- name: EnsureOrgDomainVerification :exec
-- Starts a pending proof for a domain the organization lists; an existing
-- one keeps its token and state.
INSERT INTO org_domain_verifications (org_id, domain, token)
VALUES (@org_id, @domain, @token)
ON CONFLICT (org_id, domain) DO NOTHING;

-- name: DeleteOrgDomainVerifications :exec
-- Drops the proofs of domains the organization no longer lists.
DELETE FROM org_domain_verifications
WHERE org_id = @org_id
  AND domain = ANY(@domains::text[]);

-- name: LockOrgDomainVerification :one
-- One proof of the organization, row-locked for the rest of the transaction.
SELECT * FROM org_domain_verifications
WHERE org_id = @org_id AND domain = @domain
FOR UPDATE;

-- name: VerifiedOrgDomains :many
-- The domains among @domains that the organization has verified.
SELECT domain FROM org_domain_verifications
WHERE org_id = @org_id
  AND domain = ANY(@domains::text[])
  AND verified_at IS NOT NULL
ORDER BY domain;

-- name: ReleaseDeletedOrgsDomain :exec
-- Drops the proofs of a domain held by deleted organizations, so an active
-- one can verify it.
DELETE FROM org_domain_verifications v
USING organizations o
WHERE o.id = v.org_id
  AND v.domain = @domain
  AND o.deleted_at IS NOT NULL;

-- name: MarkOrgDomainVerified :one
-- Records that the organization proved control of the domain. Fails on
-- org_domain_verifications_verified when another organization holds it.
UPDATE org_domain_verifications
SET verified_at = now()
WHERE org_id = @org_id AND domain = @domain
RETURNING *;

-- name: RemoveDomainFromOtherOrgs :many
-- Takes a domain the organization @org_id just verified off every other
-- organization's list; answers the organizations it was taken from.
UPDATE organizations
SET allowed_domains = array_remove(allowed_domains, @domain::text)
WHERE id <> @org_id
  AND @domain::text = ANY (allowed_domains)
RETURNING id;

-- name: RemoveSSODomainFromOtherOrgs :exec
-- Takes a domain the organization @org_id just verified off every other
-- organization's SSO connection.
UPDATE org_sso_connections
SET domains    = array_remove(domains, @domain::text),
    updated_at = now()
WHERE org_id <> @org_id
  AND @domain::text = ANY (domains);

-- name: DeleteOtherOrgsDomainVerifications :exec
-- Drops the pending proofs of a domain other organizations started, once
-- @org_id holds it.
DELETE FROM org_domain_verifications
WHERE domain = @domain
  AND org_id <> @org_id;
