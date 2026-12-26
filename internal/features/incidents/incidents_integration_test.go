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
	"github.com/apilens/apilens/internal/features/incidents"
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
