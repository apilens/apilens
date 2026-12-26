//go:build integration

package orgs

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/testutil"
)

// TestRequireTwoFactorIntegration checks the org setting against Postgres:
// owners and admins turn it on and off, members cannot, and every change is
// audited with its before and after values.
func TestRequireTwoFactorIntegration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	svc := New(pool, audit.New(pool))

	user := func(email string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, email_verified_at) VALUES ($1, $2, now())`, id, email); err != nil {
			t.Fatal(err)
		}
		return id
	}
	join := func(org, u uuid.UUID, role string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, org, u, role); err != nil {
			t.Fatal(err)
		}
	}
	on, off := true, false

	ada := user("ada@acme.dev")
	acme, err := svc.Create(ctx, ada, "Acme", "acme-2fa")
	if err != nil {
		t.Fatal(err)
	}
	if d, err := svc.Get(ctx, ada, acme.Slug); err != nil || d.RequireTwoFactor {
		t.Fatalf("new organization: %+v %v", d, err)
	}

	got, err := svc.Update(ctx, ada, acme.Slug, Update{RequireTwoFactor: &on})
	if err != nil || !got.RequireTwoFactor {
		t.Fatalf("owner turns it on: %+v %v", got, err)
	}
	if d, err := svc.Get(ctx, ada, acme.Slug); err != nil || !d.RequireTwoFactor {
		t.Fatalf("after turning on: %+v %v", d, err)
	}
	// Other settings leave it alone.
	name := "Acme Inc"
	if d, err := svc.Update(ctx, ada, acme.Slug, Update{Name: &name}); err != nil || !d.RequireTwoFactor {
		t.Fatalf("rename: %+v %v", d, err)
	}

	mia := user("mia@acme.dev")
	join(acme.ID, mia, RoleMember)
	if _, err := svc.Update(ctx, mia, acme.Slug, Update{RequireTwoFactor: &off}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("member turns it off: %v", err)
	}
	eli := user("eli@acme.dev")
	join(acme.ID, eli, RoleAdmin)
	if d, err := svc.Update(ctx, eli, acme.Slug, Update{RequireTwoFactor: &off}); err != nil || d.RequireTwoFactor {
		t.Fatalf("admin turns it off: %+v %v", d, err)
	}

	rows, err := pool.Query(ctx, `SELECT changes FROM audit_events WHERE event = 'org.updated' AND org_id = $1 ORDER BY id`, acme.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var seen []bool
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			t.Fatal(err)
		}
		var c struct {
			Next map[string]any `json:"next"`
		}
		if err := json.Unmarshal(raw, &c); err != nil {
			t.Fatal(err)
		}
		v, ok := c.Next["require_two_factor"].(bool)
		if !ok {
			t.Fatalf("changes without require_two_factor: %s", raw)
		}
		seen = append(seen, v)
	}
	if len(seen) != 3 || !seen[0] || !seen[1] || seen[2] {
		t.Fatalf("audited require_two_factor values = %v, want [true true false]", seen)
	}
}
