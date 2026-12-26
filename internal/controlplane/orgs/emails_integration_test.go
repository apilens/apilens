//go:build integration

package orgs

import (
	"context"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/testutil"
)

// TestOrgEmailsIntegration checks the emails organization changes send,
// against Postgres and River: the welcome email once per user, after their
// first organization, and the two-step rule's email to each member without a
// second factor, at most once a day.
func TestOrgEmailsIntegration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	reg := jobs.NewRegistry()
	// Insert-only: the jobs are checked in river_job, never worked.
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[email.SendArgs]) error { return nil }))
	jc, err := jobs.New(pool, config.JobsConfig{}, reg, time.Second, testutil.Logger(t), prometheus.NewRegistry())
	if err != nil {
		t.Fatal(err)
	}
	svc := New(pool, audit.New(pool)).WithJobs(jc)

	sent := func(template string) []email.SendArgs {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT args FROM river_job WHERE kind = 'email.send' ORDER BY id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []email.SendArgs
		for rows.Next() {
			var raw []byte
			if err := rows.Scan(&raw); err != nil {
				t.Fatal(err)
			}
			var a email.SendArgs
			if err := json.Unmarshal(raw, &a); err != nil {
				t.Fatal(err)
			}
			if a.Template == template {
				out = append(out, a)
			}
		}
		return out
	}
	to := func(as []email.SendArgs) []string {
		var out []string
		for _, a := range as {
			out = append(out, a.To)
		}
		slices.Sort(out)
		return out
	}
	user := func(addr, name string) uuid.UUID {
		t.Helper()
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name, email_verified_at) VALUES ($1, $2, $3, now())`, id, addr, name); err != nil {
			t.Fatal(err)
		}
		return id
	}

	// The first organization sends the welcome email, with the first name.
	ada := user("ada@acme.dev", "Ada Lovelace")
	acme, err := svc.Create(ctx, ada, "Acme", "acme-mail")
	if err != nil {
		t.Fatal(err)
	}
	welcome := sent(email.TemplateWelcome)
	if len(welcome) != 1 || welcome[0].To != "ada@acme.dev" || welcome[0].Data["name"] != "Ada" ||
		welcome[0].Data["org"] != "Acme" || welcome[0].Data["org_slug"] != "acme-mail" {
		t.Fatalf("welcome = %+v", welcome)
	}
	// A second one sends nothing more.
	if _, err := svc.Create(ctx, ada, "Acme Labs", "acme-labs-mail"); err != nil {
		t.Fatal(err)
	}
	if n := len(sent(email.TemplateWelcome)); n != 1 {
		t.Fatalf("welcome emails after a second organization = %d, want 1", n)
	}

	// Turning the two-step rule on emails the members without a second
	// factor: Ada (owner) and Bob, not Mia, who has a confirmed app.
	mia, bob := user("mia@acme.dev", "Mia"), user("bob@acme.dev", "")
	for _, u := range []uuid.UUID{mia, bob} {
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, acme.ID, u); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO user_totp (user_id, secret_enc, confirmed_at) VALUES ($1, '\x01', now())`, mia); err != nil {
		t.Fatal(err)
	}
	on, off := true, false
	if _, err := svc.Update(ctx, ada, acme.Slug, Update{RequireTwoFactor: &on}); err != nil {
		t.Fatal(err)
	}
	required := sent(email.TemplateOrgTwoFactorRequired)
	if got := to(required); !slices.Equal(got, []string{"ada@acme.dev", "bob@acme.dev"}) || required[0].Data["org"] != "Acme" {
		t.Fatalf("two-step emails = %+v", required)
	}
	// Turning it off and on again the same day sends nothing new; a rename
	// with the rule on sends nothing either.
	for _, u := range []Update{{RequireTwoFactor: &off}, {RequireTwoFactor: &on}} {
		if _, err := svc.Update(ctx, ada, acme.Slug, u); err != nil {
			t.Fatal(err)
		}
	}
	name := "Acme Inc"
	if _, err := svc.Update(ctx, ada, acme.Slug, Update{Name: &name}); err != nil {
		t.Fatal(err)
	}
	if n := len(sent(email.TemplateOrgTwoFactorRequired)); n != 2 {
		t.Fatalf("two-step emails after toggling = %d, want 2", n)
	}
}
