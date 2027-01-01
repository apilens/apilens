//go:build integration

package orgs

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	idkeys "github.com/apilens/apilens/internal/controlplane/identity/keys"
	"github.com/apilens/apilens/internal/testutil"
)

// TestPutSSODomainsVerifiedIntegration guards the impersonation path (#1278
// H1): an SSO connection signs in anyone at its domains, so a domain may only
// be newly listed once the organization verified it by DNS, and never while
// another organization holds it verified.
func TestPutSSODomainsVerifiedIntegration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	auditor := audit.New(pool)
	svc := New(pool, auditor)
	sealer, err := idkeys.NewSealer(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	sso := NewSSOConnections(pool, auditor, sealer, false)

	user := func(email string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, email_verified_at) VALUES ($1, $2, now())`, id, email); err != nil {
			t.Fatal(err)
		}
		return id
	}
	secret := "s3cret"
	settings := func(domains ...string) SSOSettings {
		return SSOSettings{
			Issuer:       "https://idp.example.com",
			ClientID:     "client",
			ClientSecret: &secret,
			DefaultRole:  RoleViewer,
			Domains:      domains,
		}
	}

	ada := user("ada@acme.dev")
	acme, err := svc.Create(ctx, ada, "Acme", "acme-sso-domains")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("a domain not verified by DNS is refused, even their own", func(t *testing.T) {
		for _, d := range []string{"globex.com", "acme.dev"} {
			var no *DomainNotOwnedError
			_, _, err := sso.Put(ctx, ada, acme.Slug, settings(d))
			if !errors.As(err, &no) || no.Domain != d {
				t.Fatalf("%s: err = %v, want domain_not_owned", d, err)
			}
		}
	})

	t.Run("a verified domain is accepted", func(t *testing.T) {
		list := []string{"acme.dev"}
		if _, err := svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: &list}); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE org_domain_verifications SET verified_at = now() WHERE org_id = $1 AND domain = 'acme.dev'`, acme.ID); err != nil {
			t.Fatal(err)
		}
		// mia is an owner whose email is elsewhere: the proof is the
		// organization's, not the acting owner's.
		mia := user("mia@other.dev")
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, acme.ID, mia); err != nil {
			t.Fatal(err)
		}
		if _, _, err := sso.Put(ctx, mia, acme.Slug, settings("acme.dev")); err != nil {
			t.Fatalf("put by another owner: %v", err)
		}
	})

	t.Run("the domain cannot leave the list while SSO uses it", func(t *testing.T) {
		var inUse *DomainInUseError
		_, err := svc.Update(ctx, ada, acme.Slug, Update{AllowedDomains: &[]string{}})
		if !errors.As(err, &inUse) || inUse.Domain != "acme.dev" {
			t.Fatalf("err = %v, want domain_in_use", err)
		}
	})

	t.Run("another organization cannot list the same domain", func(t *testing.T) {
		bob := user("bob@acme.dev")
		other, err := svc.Create(ctx, bob, "Acme Side", "acme-side-sso")
		if err != nil {
			t.Fatal(err)
		}
		var taken *DomainTakenError
		if _, err := svc.Update(ctx, bob, other.Slug, Update{AllowedDomains: &[]string{"acme.dev"}}); !errors.As(err, &taken) {
			t.Fatalf("list: err = %v, want domain_taken", err)
		}
		var no *DomainNotOwnedError
		if _, _, err := sso.Put(ctx, bob, other.Slug, settings("acme.dev")); !errors.As(err, &no) {
			t.Fatalf("sso: err = %v, want domain_not_owned", err)
		}
	})

	t.Run("an unverified listing from before verification stays but blocks nobody", func(t *testing.T) {
		// A connection saved before 00092 lists legacy.dev, never verified.
		cat := user("cat@legacy.dev")
		legacy, err := svc.Create(ctx, cat, "Legacy", "legacy-sso")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO org_sso_connections (org_id, issuer, client_id, client_secret_enc, domains)
			VALUES ($1, 'https://idp.example.com', 'c', '\x01', '{legacy.dev}')`, legacy.ID); err != nil {
			t.Fatal(err)
		}
		// Saving it again keeps the domain already listed.
		if _, _, err := sso.Put(ctx, cat, legacy.Slug, settings("legacy.dev")); err != nil {
			t.Fatalf("resave: %v", err)
		}
		// The real owner verifies legacy.dev and lists it on their own SSO.
		dan := user("dan@legacy.dev")
		inc, err := svc.Create(ctx, dan, "Legacy Inc", "legacy-inc")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Update(ctx, dan, inc.Slug, Update{AllowedDomains: &[]string{"legacy.dev"}}); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE org_domain_verifications SET verified_at = now() WHERE org_id = $1`, inc.ID); err != nil {
			t.Fatal(err)
		}
		if _, _, err := sso.Put(ctx, dan, inc.Slug, settings("legacy.dev")); err != nil {
			t.Fatalf("the verified owner is blocked by an unverified listing: %v", err)
		}
	})
}
