//go:build integration

package orgs

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/testutil"
)

// TestVerifyDomainIntegration checks domain ownership proof against Postgres
// (#1278 H1, M7): a TXT record with the organization's token verifies a
// listed domain, the domain is then taken off organizations that only
// claimed it (their list and SSO connection), and nobody else can list or
// verify it while the owner is active.
func TestVerifyDomainIntegration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	dns := &fakeResolver{records: map[string][]string{}}
	svc := New(pool, audit.New(pool)).WithResolver(dns)

	user := func(email string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, email_verified_at) VALUES ($1, $2, now())`, id, email); err != nil {
			t.Fatal(err)
		}
		return id
	}
	list := func(v ...string) *[]string { return &v }
	token := func(org uuid.UUID, domain string) string {
		t.Helper()
		var tok string
		if err := pool.QueryRow(ctx, `SELECT token FROM org_domain_verifications WHERE org_id = $1 AND domain = $2`, org, domain).Scan(&tok); err != nil {
			t.Fatal(err)
		}
		return tok
	}

	// eve has a verified address at corp.dev and claims it first, with an SSO
	// connection left over from before verification existed.
	eve := user("eve@corp.dev")
	evil, err := svc.Create(ctx, eve, "Evil", "evil-corp")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Update(ctx, eve, evil.Slug, Update{AllowedDomains: list("corp.dev")}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO org_sso_connections (org_id, issuer, client_id, client_secret_enc, domains)
		VALUES ($1, 'https://evil.example.com', 'c', '\x01', '{corp.dev}')`, evil.ID); err != nil {
		t.Fatal(err)
	}

	// The real company lists it too: a pending claim blocks nobody.
	ada := user("ada@corp.dev")
	corp, err := svc.Create(ctx, ada, "Corp", "corp")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Update(ctx, ada, corp.Slug, Update{AllowedDomains: list("corp.dev")}); err != nil {
		t.Fatalf("the real owner was blocked by a pending claim: %v", err)
	}

	t.Run("no record is refused and stays pending", func(t *testing.T) {
		if _, err := svc.VerifyDomain(ctx, ada, corp.Slug, "corp.dev"); !errors.Is(err, ErrDomainTXTNotFound) {
			t.Fatalf("err = %v, want ErrDomainTXTNotFound", err)
		}
		// Another organization's token does not count.
		dns.records["corp.dev"] = []string{DomainTXTPrefix + token(evil.ID, "corp.dev")}
		if _, err := svc.VerifyDomain(ctx, ada, corp.Slug, "corp.dev"); !errors.Is(err, ErrDomainTXTNotFound) {
			t.Fatalf("err = %v, want ErrDomainTXTNotFound for another organization's token", err)
		}
		d, err := svc.Get(ctx, ada, corp.Slug)
		if err != nil || len(d.Domains) != 1 || d.Domains[0].VerifiedAt != nil {
			t.Fatalf("domains = %+v (%v)", d.Domains, err)
		}
	})

	t.Run("only managers verify, and only listed domains", func(t *testing.T) {
		viewer := user("vic@corp.dev")
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, corp.ID, viewer); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.VerifyDomain(ctx, viewer, corp.Slug, "corp.dev"); !errors.Is(err, ErrForbidden) {
			t.Fatalf("member: err = %v, want ErrForbidden", err)
		}
		if _, err := svc.VerifyDomain(ctx, ada, corp.Slug, "other.dev"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unlisted: err = %v, want ErrNotFound", err)
		}
		if _, err := svc.VerifyDomain(ctx, user("out@else.dev"), corp.Slug, "corp.dev"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("outsider: err = %v, want ErrNotFound", err)
		}
	})

	t.Run("the owner's record verifies and releases the squatter", func(t *testing.T) {
		dns.records["corp.dev"] = []string{"v=spf1 -all", DomainTXTPrefix + token(corp.ID, "corp.dev")}
		d, err := svc.VerifyDomain(ctx, ada, corp.Slug, "corp.dev")
		if err != nil {
			t.Fatalf("verify: %v", err)
		}
		if len(d.Domains) != 1 || d.Domains[0].VerifiedAt == nil {
			t.Fatalf("domains = %+v", d.Domains)
		}
		var allowed, ssoDomains []string
		var proofs int
		if err := pool.QueryRow(ctx, `SELECT o.allowed_domains, c.domains,
			(SELECT count(*) FROM org_domain_verifications WHERE org_id = o.id)
			FROM organizations o JOIN org_sso_connections c ON c.org_id = o.id WHERE o.id = $1`, evil.ID).
			Scan(&allowed, &ssoDomains, &proofs); err != nil {
			t.Fatal(err)
		}
		if len(allowed) != 0 || len(ssoDomains) != 0 || proofs != 0 {
			t.Fatalf("squatter keeps allowed %v, sso %v, proofs %d", allowed, ssoDomains, proofs)
		}
		var meta map[string]any
		if err := pool.QueryRow(ctx, `SELECT metadata FROM audit_events WHERE event = 'org.domain_verified' AND org_id = $1`, corp.ID).Scan(&meta); err != nil {
			t.Fatal(err)
		}
		if meta["domain"] != "corp.dev" || !slices.Equal(meta["released_from"].([]any), []any{evil.ID.String()}) {
			t.Fatalf("audit metadata = %v", meta)
		}
	})

	t.Run("a verified domain is answered without a lookup", func(t *testing.T) {
		asked := len(dns.asked)
		if _, err := svc.VerifyDomain(ctx, ada, corp.Slug, "corp.dev"); err != nil || len(dns.asked) != asked {
			t.Fatalf("err = %v, lookups %d -> %d", err, asked, len(dns.asked))
		}
	})

	t.Run("nobody else can list or verify it", func(t *testing.T) {
		var taken *DomainTakenError
		if _, err := svc.Update(ctx, eve, evil.Slug, Update{AllowedDomains: list("corp.dev")}); !errors.As(err, &taken) {
			t.Fatalf("err = %v, want domain_taken", err)
		}
	})

	t.Run("a deleted owner's proof is released", func(t *testing.T) {
		if _, err := pool.Exec(ctx, `UPDATE organizations SET deleted_at = now() WHERE id = $1`, corp.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Update(ctx, eve, evil.Slug, Update{AllowedDomains: list("corp.dev")}); err != nil {
			t.Fatal(err)
		}
		dns.records["corp.dev"] = []string{DomainTXTPrefix + token(evil.ID, "corp.dev")}
		if _, err := svc.VerifyDomain(ctx, eve, evil.Slug, "corp.dev"); err != nil {
			t.Fatalf("verify after the owner was deleted: %v", err)
		}
	})
}
