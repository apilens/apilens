-- Domain ownership proof. An organization listing an email domain
-- (organizations.allowed_domains) has only claimed it; it owns it once it has
-- proved control of the domain's DNS with a TXT record
-- "apilens-verification=<token>" on the domain itself (#1278 H1, M7).
--
--   organizations 1 ── 0..n org_domain_verifications.org_id
--
-- org_domain_verifications: one row per domain an organization lists. token
-- is the random value the TXT record must carry; it stays the same until the
-- domain is removed from the list. verified_at is set when a check found the
-- record (NULL while pending). At most one organization holds a domain
-- verified (org_domain_verifications_verified); verifying it takes it away
-- from organizations that only claimed it.
--
-- Only a verified domain may be added to an SSO connection, is honoured by the
-- SSO sign-in, lookup and enforcement, or blocks another organization from
-- listing it. A pending claim does none of these.
--
-- Existing data: every domain active organizations already list (including
-- the domains of their SSO connections, which are added to allowed_domains so
-- they can be verified from Organization settings) starts pending. SSO for
-- those domains stops signing anyone in until an owner verifies them.

-- +goose Up
CREATE TABLE IF NOT EXISTS org_domain_verifications (
    org_id      uuid        NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    domain      text        NOT NULL CHECK (length(domain) > 0 AND domain = lower(domain)),
    token       text        NOT NULL CHECK (length(token) >= 32),
    created_at  timestamptz NOT NULL DEFAULT now(),
    verified_at timestamptz,
    PRIMARY KEY (org_id, domain)
);
CREATE UNIQUE INDEX IF NOT EXISTS org_domain_verifications_verified
    ON org_domain_verifications (domain)
    WHERE verified_at IS NOT NULL;

UPDATE organizations o
SET allowed_domains = o.allowed_domains || ARRAY(
        SELECT d FROM unnest(c.domains) AS d
        WHERE NOT d = ANY (o.allowed_domains))
FROM org_sso_connections c
WHERE c.org_id = o.id
  AND o.deleted_at IS NULL
  AND NOT c.domains <@ o.allowed_domains;

INSERT INTO org_domain_verifications (org_id, domain, token)
SELECT o.id, d.domain, replace(gen_random_uuid()::text, '-', '')
FROM organizations o
CROSS JOIN LATERAL unnest(o.allowed_domains) AS d(domain)
WHERE o.deleted_at IS NULL
ON CONFLICT DO NOTHING;

-- +goose Down
-- The SSO domains copied into allowed_domains stay: they were claimed anyway.
DROP TABLE IF EXISTS org_domain_verifications;
