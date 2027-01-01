package orgs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// DomainTXTPrefix starts the DNS TXT record that proves an organization
// controls a domain: "apilens-verification=<token>" on the domain itself.
const DomainTXTPrefix = "apilens-verification="

// domainLookupTimeout bounds the DNS lookup of a domain verification.
const domainLookupTimeout = 5 * time.Second

// ErrDomainTXTNotFound is returned by VerifyDomain when the domain has no
// TXT record with the organization's token (or the lookup failed).
var ErrDomainTXTNotFound = errors.New("orgs: domain verification record not found")

// DomainNotVerifiedError is returned by Update when a domain is added that
// the acting user's own verified email is not at: otherwise one organization
// could list a domain it has nothing to do with.
type DomainNotVerifiedError struct {
	Domain string
}

func (e *DomainNotVerifiedError) Error() string {
	return "orgs: domain not verified: " + e.Domain
}

// DomainNotOwnedError is returned when an SSO connection lists a domain the
// organization has not verified by DNS: a connection signs in anyone at its
// domains, so it needs proof that the organization controls them.
type DomainNotOwnedError struct {
	Domain string
}

func (e *DomainNotOwnedError) Error() string {
	return "orgs: domain not verified by dns: " + e.Domain
}

// DomainTakenError is returned when another active organization has already
// verified a domain: a verified domain belongs to one of them.
type DomainTakenError struct {
	Domain string
}

func (e *DomainTakenError) Error() string {
	return "orgs: domain already claimed: " + e.Domain
}

// DomainInUseError is returned by Update when a domain is removed that the
// organization's SSO connection still lists: removing it would drop its
// proof and stop single sign-on for it.
type DomainInUseError struct {
	Domain string
}

func (e *DomainInUseError) Error() string {
	return "orgs: domain used by sso: " + e.Domain
}

// DomainStatus is a listed domain and its ownership proof.
type DomainStatus struct {
	Domain string
	// Token is what the TXT record carries after DomainTXTPrefix.
	Token string
	// VerifiedAt is when the organization proved control of the domain;
	// nil while pending.
	VerifiedAt *time.Time
}

// TXTRecord is the value of the TXT record to add on the domain.
func (d DomainStatus) TXTRecord() string { return DomainTXTPrefix + d.Token }

// TXTResolver looks up DNS TXT records; *net.Resolver satisfies it.
type TXTResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

// WithResolver sets the resolver domain verifications look up TXT records
// with (net.DefaultResolver when not called).
func (s *Service) WithResolver(r TXTResolver) *Service {
	s.resolver = r
	return s
}

func (s *Service) txtResolver() TXTResolver {
	if s.resolver == nil {
		return net.DefaultResolver
	}
	return s.resolver
}

// newDomainToken returns a random verification token (32 hex characters).
func newDomainToken() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// addedDomains returns the domains of next that cur does not already have,
// in order: only these need to be verified.
func addedDomains(cur, next []string) []string {
	var added []string
	for _, d := range next {
		if !slices.Contains(cur, d) {
			added = append(added, d)
		}
	}
	return added
}

// unverifiedDomain returns the first added domain that email is not at (an
// exact match, so a subdomain does not count), or "" when all of them are.
func unverifiedDomain(added []string, email string) string {
	own := ""
	if at := strings.LastIndexByte(email, '@'); at >= 0 {
		own = strings.ToLower(strings.TrimSuffix(email[at+1:], "."))
	}
	for _, d := range added {
		if own == "" || d != own {
			return d
		}
	}
	return ""
}

// checkDomains enforces the listed-domain rules for org: a domain newly
// added must be the one of user's own verified email, no other active
// organization may have verified it, and a domain the organization's SSO
// connection lists cannot be removed. A domain another organization only
// listed does not block: it is theirs once they verify it. Runs in the
// Update transaction.
func checkDomains(ctx context.Context, q *db.Queries, user, org uuid.UUID, cur, next []string) error {
	added := addedDomains(cur, next)
	if len(added) > 0 {
		row, err := q.GetUserEmail(ctx, user)
		if err != nil {
			return fmt.Errorf("orgs: read acting user email: %w", err)
		}
		email := row.Email
		if row.EmailVerifiedAt == nil {
			email = ""
		}
		if d := unverifiedDomain(added, email); d != "" {
			return &DomainNotVerifiedError{Domain: d}
		}
	}
	for _, d := range next {
		_, err := q.OrganizationOwningDomain(ctx, db.OrganizationOwningDomainParams{Domain: d, OrgID: org})
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return fmt.Errorf("orgs: domain owner lookup: %w", err)
		default:
			return &DomainTakenError{Domain: d}
		}
	}
	if removed := addedDomains(next, cur); len(removed) > 0 {
		conn, err := q.GetOrgSSOConnection(ctx, org)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return fmt.Errorf("orgs: get sso connection: %w", err)
		default:
			for _, d := range removed {
				if slices.Contains(conn.Domains, d) {
					return &DomainInUseError{Domain: d}
				}
			}
		}
	}
	return nil
}

// syncDomainVerifications starts a pending proof for each domain of next
// that has none and drops the proofs of the domains removed from cur. Runs
// in the Update transaction.
func syncDomainVerifications(ctx context.Context, q *db.Queries, org uuid.UUID, cur, next []string) error {
	for _, d := range next {
		if err := q.EnsureOrgDomainVerification(ctx, db.EnsureOrgDomainVerificationParams{OrgID: org, Domain: d, Token: newDomainToken()}); err != nil {
			return fmt.Errorf("orgs: start domain verification: %w", err)
		}
	}
	if removed := addedDomains(next, cur); len(removed) > 0 {
		if err := q.DeleteOrgDomainVerifications(ctx, db.DeleteOrgDomainVerificationsParams{OrgID: org, Domains: removed}); err != nil {
			return fmt.Errorf("orgs: drop domain verifications: %w", err)
		}
	}
	return nil
}

// domainStatuses returns the listed domains in order with their proofs. A
// listed domain without a proof row shows as pending without a token.
func domainStatuses(ctx context.Context, q *db.Queries, org uuid.UUID, listed []string) ([]DomainStatus, error) {
	rows, err := q.ListOrgDomainVerifications(ctx, org)
	if err != nil {
		return nil, fmt.Errorf("orgs: list domain verifications: %w", err)
	}
	out := make([]DomainStatus, 0, len(listed))
	for _, d := range listed {
		st := DomainStatus{Domain: d}
		for _, r := range rows {
			if r.Domain == d {
				st.Token, st.VerifiedAt = r.Token, r.VerifiedAt
				break
			}
		}
		out = append(out, st)
	}
	return out, nil
}

// VerifyDomain checks that the domain, which the organization slug lists,
// carries the organization's TXT record, and if so marks it verified on
// behalf of user, who must be an owner or admin. Verifying takes the domain
// off every other organization's domains and SSO connection, where it was
// only claimed. A domain another active organization already verified is
// *DomainTakenError; no matching record is ErrDomainTXTNotFound; a domain
// the organization does not list is ErrNotFound. An already verified domain
// is answered as is, without a lookup. Audited as org.domain_verified.
func (s *Service) VerifyDomain(ctx context.Context, user uuid.UUID, slug, domain string) (Detail, error) {
	token, verified, err := s.pendingDomain(ctx, user, slug, domain)
	if err != nil {
		return Detail{}, err
	}
	if !verified {
		// The lookup runs outside any transaction: no lock is held across
		// network I/O.
		if !s.hasTXT(ctx, domain, token) {
			return Detail{}, ErrDomainTXTNotFound
		}
		if err := s.markVerified(ctx, user, slug, domain, token); err != nil {
			return Detail{}, err
		}
	}
	return s.Get(ctx, user, slug)
}

// pendingDomain returns the token of domain's proof, starting one if the
// organization lists the domain but has none yet, and whether it is
// verified already.
func (s *Service) pendingDomain(ctx context.Context, user uuid.UUID, slug, domain string) (string, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", false, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	cur, err := lockMember(ctx, q, user, slug)
	if err != nil {
		return "", false, err
	}
	if !CanManage(cur.Role) {
		return "", false, ErrForbidden
	}
	if !slices.Contains(cur.AllowedDomains, domain) {
		return "", false, ErrNotFound
	}
	if err := q.EnsureOrgDomainVerification(ctx, db.EnsureOrgDomainVerificationParams{OrgID: cur.ID, Domain: domain, Token: newDomainToken()}); err != nil {
		return "", false, fmt.Errorf("orgs: start domain verification: %w", err)
	}
	v, err := q.LockOrgDomainVerification(ctx, db.LockOrgDomainVerificationParams{OrgID: cur.ID, Domain: domain})
	if err != nil {
		return "", false, fmt.Errorf("orgs: read domain verification: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return "", false, fmt.Errorf("orgs: commit: %w", err)
	}
	return v.Token, v.VerifiedAt != nil, nil
}

// hasTXT reports whether domain has a TXT record DomainTXTPrefix+token. A
// failed lookup counts as no record.
func (s *Service) hasTXT(ctx context.Context, domain, token string) bool {
	ctx, cancel := context.WithTimeout(ctx, domainLookupTimeout)
	defer cancel()
	records, err := s.txtResolver().LookupTXT(ctx, domain)
	if err != nil {
		return false
	}
	want := DomainTXTPrefix + token
	for _, r := range records {
		if strings.TrimSpace(r) == want {
			return true
		}
	}
	return false
}

// markVerified records the proof of domain with token and releases the
// domain from the organizations that only claimed it, in one transaction.
func (s *Service) markVerified(ctx context.Context, user uuid.UUID, slug, domain, token string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	// Everything is checked again: the organization, role, list or token
	// may have changed during the lookup.
	cur, err := lockMember(ctx, q, user, slug)
	if err != nil {
		return err
	}
	if !CanManage(cur.Role) {
		return ErrForbidden
	}
	if !slices.Contains(cur.AllowedDomains, domain) {
		return ErrNotFound
	}
	v, err := q.LockOrgDomainVerification(ctx, db.LockOrgDomainVerificationParams{OrgID: cur.ID, Domain: domain})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("orgs: read domain verification: %w", err)
	}
	if v.Token != token {
		return ErrDomainTXTNotFound
	}
	if v.VerifiedAt != nil {
		return tx.Commit(ctx)
	}
	if err := q.ReleaseDeletedOrgsDomain(ctx, domain); err != nil {
		return fmt.Errorf("orgs: release deleted organizations' domain: %w", err)
	}
	if _, err := q.OrganizationOwningDomain(ctx, db.OrganizationOwningDomainParams{Domain: domain, OrgID: cur.ID}); err == nil {
		return &DomainTakenError{Domain: domain}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("orgs: domain owner lookup: %w", err)
	}
	if _, err := q.MarkOrgDomainVerified(ctx, db.MarkOrgDomainVerifiedParams{OrgID: cur.ID, Domain: domain}); err != nil {
		if isViolation(err, "23505", "org_domain_verifications_verified") {
			// Another organization verified it concurrently.
			return &DomainTakenError{Domain: domain}
		}
		return fmt.Errorf("orgs: mark domain verified: %w", err)
	}
	released, err := q.RemoveDomainFromOtherOrgs(ctx, db.RemoveDomainFromOtherOrgsParams{Domain: domain, OrgID: cur.ID})
	if err != nil {
		return fmt.Errorf("orgs: release domain: %w", err)
	}
	if err := q.RemoveSSODomainFromOtherOrgs(ctx, db.RemoveSSODomainFromOtherOrgsParams{Domain: domain, OrgID: cur.ID}); err != nil {
		return fmt.Errorf("orgs: release sso domain: %w", err)
	}
	if err := q.DeleteOtherOrgsDomainVerifications(ctx, db.DeleteOtherOrgsDomainVerificationsParams{Domain: domain, OrgID: cur.ID}); err != nil {
		return fmt.Errorf("orgs: drop other domain verifications: %w", err)
	}
	from := make([]string, 0, len(released))
	for _, id := range released {
		from = append(from, id.String())
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:   &user,
		Actor:  &user,
		Kind:   audit.OrgDomainVerified,
		Org:    &cur.ID,
		Target: orgTarget(cur.ID, cur.Name),
		Meta:   map[string]any{"org_id": cur.ID.String(), "slug": cur.Slug, "domain": domain, "released_from": from},
	}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("orgs: commit: %w", err)
	}
	return nil
}

// checkSSODomains enforces the ownership rule for an SSO connection's
// domains, which decide whose accounts the provider may sign in: a domain
// newly listed must be one the organization has verified by DNS, and no
// other organization may have a verified listing of it. Domains already
// listed may stay unverified (connections from before verification
// existed); the sign-in ignores them until they are verified.
func checkSSODomains(ctx context.Context, q *db.Queries, org uuid.UUID, cur, next []string) error {
	if added := addedDomains(cur, next); len(added) > 0 {
		verified, err := q.VerifiedOrgDomains(ctx, db.VerifiedOrgDomainsParams{OrgID: org, Domains: added})
		if err != nil {
			return fmt.Errorf("orgs: verified domains: %w", err)
		}
		for _, d := range added {
			if !slices.Contains(verified, d) {
				return &DomainNotOwnedError{Domain: d}
			}
		}
	}
	taken, err := q.SSODomainsOfOtherOrgs(ctx, db.SSODomainsOfOtherOrgsParams{OrgID: org, Domains: next})
	if err != nil {
		return fmt.Errorf("orgs: check sso domains: %w", err)
	}
	if len(taken) > 0 {
		return &SSODomainTakenError{Domains: taken}
	}
	return nil
}
