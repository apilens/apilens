//go:build integration

package incidents_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/testutil"
)

// TestReferences opens Incidents against real Postgres: references count up
// per project, two projects each start at INC-1 and openings racing in one
// project never share a number.
func TestReferences(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	shop, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	docs, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "globex", ProjectSlug: "docs", AppSlug: "site", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	open := func(project, app uuid.UUID) db.Incident {
		t.Helper()
		var inc db.Incident
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			inc, err = incidents.Open(ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, ctx, tx), Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout 5xx"},
				ProjectID: project, AppID: app, AppName: "storefront", Environment: "production", StartedAt: time.Now().UTC(),
			})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc
	}

	t.Run("sequential and per project", func(t *testing.T) {
		a, b, c := open(shop.ProjectID, shop.AppID), open(shop.ProjectID, shop.AppID), open(docs.ProjectID, docs.AppID)
		if a.Ref != 1 || b.Ref != 2 || c.Ref != 1 {
			t.Fatalf("refs = %d, %d, %d; want 1, 2, 1", a.Ref, b.Ref, c.Ref)
		}
		if got := incidents.Reference(b.Ref); got != "INC-2" {
			t.Errorf("Reference = %q", got)
		}
	})

	t.Run("a rolled-back opening hands out no number", func(t *testing.T) {
		before := open(shop.ProjectID, shop.AppID).Ref
		_ = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			if _, err := incidents.Open(ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, ctx, tx), Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "r"},
				ProjectID: shop.ProjectID, AppID: shop.AppID, AppName: "a", Environment: "production", StartedAt: time.Now().UTC(),
			}); err != nil {
				t.Fatal(err)
			}
			return errors.New("roll back")
		})
		if after := open(shop.ProjectID, shop.AppID).Ref; after != before+1 {
			t.Fatalf("ref after rollback = %d, want %d", after, before+1)
		}
	})

	t.Run("concurrent openings never share a number", func(t *testing.T) {
		const n = 25
		refs := make([]int32, n)
		var wg sync.WaitGroup
		for i := range n {
			wg.Add(1)
			go func() {
				defer wg.Done()
				refs[i] = open(docs.ProjectID, docs.AppID).Ref
			}()
		}
		wg.Wait()
		slices.Sort(refs)
		if len(slices.Compact(slices.Clone(refs))) != n {
			t.Fatalf("duplicate references: %v", refs)
		}
		if refs[n-1]-refs[0] != n-1 {
			t.Errorf("references are not consecutive: %v", refs)
		}
	})
}

// TestFingerprintAlertStaysInItsEnvironmentAndApp: an Issue Alert never
// reopens, or becomes a Recurrence of, a resolved Incident in another
// environment or app, even with the same Fingerprint (ADR 0015).
func TestFingerprintAlertStaysInItsEnvironmentAndApp(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	t0 := time.Now().UTC().Truncate(time.Minute).Add(-3 * time.Hour)
	at := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	type shop struct{ project, app, other uuid.UUID }
	newShop := func(t *testing.T, org, project string) shop {
		t.Helper()
		seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: org, ProjectSlug: project, AppSlug: "storefront", Environment: "production"})
		if err != nil {
			t.Fatal(err)
		}
		other, err := db.New(pool).UpsertApp(ctx, db.UpsertAppParams{ID: uuid.New(), ProjectID: seed.ProjectID, Slug: "admin", Name: "admin"})
		if err != nil {
			t.Fatal(err)
		}
		return shop{project: seed.ProjectID, app: seed.AppID, other: other.ID}
	}
	place := func(t *testing.T, s shop, app uuid.UUID, env string, m int) (db.Incident, incidents.Placement) {
		t.Helper()
		var inc db.Incident
		var placed incidents.Placement
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			inc, placed, err = incidents.Place(ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, ctx, tx), Source: incidents.Source{Kind: incidents.SourceDetector, Key: "issue_escalation", Name: "Issue escalation"},
				ProjectID: s.project, AppID: app, AppName: "storefront", Environment: env, Endpoint: "POST /upload",
				Fingerprint: diskFull, IssueTitle: "412 Insufficient disk space", StartedAt: at(m),
			})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc, placed
	}
	resolve := func(t *testing.T, id uuid.UUID, m int) {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE incidents SET state = 'resolved', resolved_at = $2 WHERE id = $1`, id, at(m)); err != nil {
			t.Fatal(err)
		}
	}
	wantNew := func(t *testing.T, name string, inc db.Incident, placed incidents.Placement, first uuid.UUID) {
		t.Helper()
		if placed != incidents.Opened || inc.ID == first {
			t.Errorf("%s: placement %v on %s, want a new Incident", name, placed, inc.ID)
		}
		if inc.RecurrenceOf != nil {
			t.Errorf("%s: Recurrence of %s, want none", name, *inc.RecurrenceOf)
		}
	}

	t.Run("inside the reopen window", func(t *testing.T) {
		s := newShop(t, "acme", "shop")
		first, _ := place(t, s, s.app, "production", 0)
		resolve(t, first.ID, 10)
		inc, placed := place(t, s, s.app, "staging", 20)
		wantNew(t, "staging", inc, placed, first.ID)
		inc, placed = place(t, s, s.other, "production", 21)
		wantNew(t, "other app", inc, placed, first.ID)
		if inc, placed = place(t, s, s.app, "production", 22); placed != incidents.Reopened || inc.ID != first.ID {
			t.Errorf("same app and environment: placement %v on %s, want %s reopened", placed, inc.ID, first.ID)
		}
	})

	t.Run("after the reopen window", func(t *testing.T) {
		s := newShop(t, "globex", "store")
		first, _ := place(t, s, s.app, "production", 0)
		resolve(t, first.ID, 10)
		inc, placed := place(t, s, s.app, "staging", 60)
		wantNew(t, "staging", inc, placed, first.ID)
		inc, placed = place(t, s, s.other, "production", 61)
		wantNew(t, "other app", inc, placed, first.ID)
		inc, placed = place(t, s, s.app, "production", 62)
		if placed != incidents.Opened || inc.RecurrenceOf == nil || *inc.RecurrenceOf != first.ID {
			t.Errorf("same app and environment: placement %v, Recurrence of %v, want a new Recurrence of %s", placed, inc.RecurrenceOf, first.ID)
		}
	})
}

// insertAlert adds a bare resolved alert event for a throwaway rule-less
// threshold Alert and returns its id.
func insertAlert(t *testing.T, ctx context.Context, tx pgx.Tx) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if _, err := tx.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, now())`, id); err != nil {
		t.Fatal(err)
	}
	return id
}
