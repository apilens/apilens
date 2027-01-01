//go:build integration

package orgs

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/testutil"
)

// TestUpdateAllowedDomainsIntegration checks the listed-domain rules against
// Postgres: a domain may only be added by someone whose own verified email is
// at it, it starts pending, and only an organization that verified it by DNS
// keeps others from listing it.
func TestUpdateAllowedDomainsIntegration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	svc := New(pool, audit.New(pool))

	user := func(email string, verified bool) uuid.UUID {
		t.Helper()
		id := uuid.New()
		at := "NULL"
		if verified {
			at = "now()"
		}
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, email_verified_at) VALUES ($1, $2, `+at+`)`, id, email); err != nil {
			t.Fatal(err)
		}
		return id
	}
	domains := func(v ...string) *[]string { return &v }

	ada := user("ada@acme.dev", true)
	acme, err := svc.Create(ctx, ada, "Acme", "acme-domains")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("their own domain is accepted", func(t *testing.T) {
		got, err := svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: domains("acme.dev")})
		if err != nil {
			t.Fatalf("update: %v", err)
		}
		if len(got.AllowedDomains) != 1 || got.AllowedDomains[0] != "acme.dev" {
			t.Fatalf("domains = %v", got.AllowedDomains)
		}
	})

	t.Run("someone else's domain is refused", func(t *testing.T) {
		var nv *DomainNotVerifiedError
		_, err := svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: domains("acme.dev", "globex.com")})
		if !errors.As(err, &nv) || nv.Domain != "globex.com" {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("an unverified email can add nothing", func(t *testing.T) {
		eli := user("eli@beta.dev", false)
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'admin')`, acme.ID, eli); err != nil {
			t.Fatal(err)
		}
		var nv *DomainNotVerifiedError
		_, err := svc.Update(ctx, eli, acme.Slug, Update{AllowedDomains: domains("acme.dev", "beta.dev")})
		if !errors.As(err, &nv) || nv.Domain != "beta.dev" {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("a domain already stored is kept without re-verifying", func(t *testing.T) {
		// acme.dev is stored; mia, whose email is elsewhere, may still save the list.
		mia := user("mia@other.dev", true)
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'admin')`, acme.ID, mia); err != nil {
			t.Fatal(err)
		}
		got, err := svc.Update(ctx, mia, acme.Slug, Update{AllowedDomains: domains("acme.dev")})
		if err != nil {
			t.Fatalf("update: %v", err)
		}
		if !slices.Equal(got.AllowedDomains, []string{"acme.dev"}) {
			t.Fatalf("allowed domains = %v", got.AllowedDomains)
		}
	})

	t.Run("a listed domain starts pending with a TXT record", func(t *testing.T) {
		got, err := svc.Get(ctx, ada, acme.Slug)
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Domains) != 1 || got.Domains[0].Domain != "acme.dev" || got.Domains[0].VerifiedAt != nil ||
			len(got.Domains[0].Token) != 32 || !strings.HasPrefix(got.Domains[0].TXTRecord(), DomainTXTPrefix) {
			t.Fatalf("domains = %+v", got.Domains)
		}
	})

	t.Run("a pending claim does not block another organization", func(t *testing.T) {
		bob := user("bob@acme.dev", true)
		other, err := svc.Create(ctx, bob, "Acme Side", "acme-side")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Update(ctx, bob, other.Slug, Update{AllowedDomains: domains("acme.dev")}); err != nil {
			t.Fatalf("a squatter's unverified claim must not block: %v", err)
		}

		// Once one of them proves it by DNS, the other can no longer list it.
		if _, err := pool.Exec(ctx, `UPDATE org_domain_verifications SET verified_at = now() WHERE org_id = $1`, other.ID); err != nil {
			t.Fatal(err)
		}
		var taken *DomainTakenError
		_, err = svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: domains("acme.dev")})
		if !errors.As(err, &taken) || taken.Domain != "acme.dev" {
			t.Fatalf("err = %v, want domain_taken", err)
		}

		// A deleted owner releases it.
		if _, err := pool.Exec(ctx, `UPDATE organizations SET deleted_at = now() WHERE id = $1`, other.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: domains("acme.dev")}); err != nil {
			t.Fatalf("after the owner was deleted: %v", err)
		}
	})

	t.Run("removing a domain drops its proof", func(t *testing.T) {
		if _, err := svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: domains()}); err != nil {
			t.Fatal(err)
		}
		var n int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM org_domain_verifications WHERE org_id = $1`, acme.ID).Scan(&n); err != nil || n != 0 {
			t.Fatalf("proofs left = %d (%v)", n, err)
		}
	})
}
