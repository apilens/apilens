//go:build integration

package incidents_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/testutil"
)

// TestResolveOnDeploy: an Incident that asked to resolve when a deploy lands
// resolves, once the Refresher runs, on the first deploy of its app in its
// environment after the request, whatever deploys came before it or elsewhere.
// The Timeline names the deploy and no person, the resolution is announced,
// and the same cause firing again reopens it.
func TestResolveOnDeploy(t *testing.T) {
	f := newImpactFixture(t)
	q := db.New(f.pool)
	ada := incidents.Actor{UserID: uuid.New(), Label: "Ada"}
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada.UserID); err != nil {
		t.Fatal(err)
	}
	source := incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout 5xx"}
	place := func(t *testing.T) (db.Incident, incidents.Placement) {
		t.Helper()
		var inc db.Incident
		var placement incidents.Placement
		err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
			var err error
			inc, placement, err = incidents.Place(f.ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, f.ctx, tx), Source: source, ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, AppName: "storefront",
				Environment: "production", StartedAt: time.Now().UTC(),
			})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc, placement
	}
	deploy := func(t *testing.T, app uuid.UUID, environment, release, commit string, firstSeen time.Time, reportedAt *time.Time) {
		t.Helper()
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, reported_at)
			VALUES ($1, $2, $3, $4, $5, $6, $6, 'inferred', $7)`, f.seed.ProjectID, app, environment, release, commit, firstSeen, reportedAt); err != nil {
			t.Fatal(err)
		}
	}
	timeline := func(t *testing.T, id uuid.UUID) []db.IncidentTimeline {
		t.Helper()
		rows, err := q.ListIncidentTimeline(f.ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}
	get := func(t *testing.T, id uuid.UUID) db.Incident {
		t.Helper()
		var inc db.Incident
		if err := f.pool.QueryRow(f.ctx, `SELECT state, resolved_at, resolve_on_deploy_since FROM incidents WHERE id = $1`, id).
			Scan(&inc.State, &inc.ResolvedAt, &inc.ResolveOnDeploySince); err != nil {
			t.Fatal(err)
		}
		return inc
	}

	var announced atomic.Int32
	refresher := incidents.NewRefresher(f.pool, incidents.NewReader(f.conn), testutil.Logger(t), incidents.RefreshOptions{
		Now:        func() time.Time { return time.Now().UTC().Add(time.Minute) },
		OnResolved: func(_ context.Context, _ pgx.Tx, _ uuid.UUID, _ time.Time) error { announced.Add(1); return nil },
	})
	run := func() {
		t.Helper()
		if err := refresher.Run(f.ctx); err != nil {
			t.Fatal(err)
		}
	}

	inc, _ := place(t)
	if _, err := incidents.RequestResolveOnDeploy(f.ctx, q, inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	if _, err := incidents.RequestResolveOnDeploy(f.ctx, q, inc.ID, ada); !errors.Is(err, incidents.ErrState) {
		t.Fatalf("asking twice = %v, want ErrState", err)
	}
	since := *get(t, inc.ID).ResolveOnDeploySince

	// None of these is the next deploy of its app in its environment.
	deploy(t, f.seed.AppID, "production", "v1", "old", since.Add(-time.Minute), nil)
	deploy(t, f.seed.AppID, "staging", "v9", "other-env", since.Add(time.Second), nil)
	deploy(t, uuid.New(), "production", "v9", "other-app", since.Add(time.Second), nil)
	earlier := since.Add(-time.Hour)
	deploy(t, f.seed.AppID, "production", "v1.5", "reported-early", since.Add(time.Second), &earlier)
	run()
	if got := get(t, inc.ID); got.State != "open" || got.ResolveOnDeploySince == nil {
		t.Fatalf("after deploys that do not count: %+v, want it still open and asking", got)
	}

	// A deploy first seen before the request but reported after it counts, by
	// its reported time.
	later := since.Add(2 * time.Second)
	deploy(t, f.seed.AppID, "production", "v2.31.1", "abc123", since.Add(-2*time.Hour), &later)
	run()
	got := get(t, inc.ID)
	if got.State != "resolved" || got.ResolvedAt == nil || got.ResolveOnDeploySince != nil {
		t.Fatalf("after the deploy: %+v, want resolved with the request cleared", got)
	}
	entries := timeline(t, inc.ID)
	last := entries[len(entries)-1]
	var payload struct {
		Release, Commit string
		FiringAlerts    []any `json:"firing_alerts"`
	}
	if err := json.Unmarshal(last.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if last.Kind != "resolved" || last.ActorKind != "system" || last.ActorUserID != nil || payload.Release != "v2.31.1" || payload.Commit != "abc123" || len(payload.FiringAlerts) != 1 {
		t.Fatalf("last entry = %+v payload %+v, want the system's resolved naming v2.31.1 and abc123 and the Alert still firing", last, payload)
	}
	if entries[2].Kind != "resolve_on_deploy" || entries[2].ActorLabel != "Ada" {
		t.Fatalf("the request entry = %+v, want resolve_on_deploy naming Ada", entries[2])
	}
	if announced.Load() != 1 {
		t.Fatalf("announced %d resolutions, want 1", announced.Load())
	}
	run()
	if announced.Load() != 1 || len(timeline(t, inc.ID)) != len(entries) {
		t.Fatalf("a resolved Incident was resolved again: announced %d, entries %d, want %d", announced.Load(), len(timeline(t, inc.ID)), len(entries))
	}

	// The fix did not work: the same cause fires again within the reopen window.
	again, placement := place(t)
	if placement != incidents.Reopened || again.ID != inc.ID {
		t.Fatalf("recurrence placed as %v on %v, want it to reopen %v", placement, again.ID, inc.ID)
	}
	if got := get(t, inc.ID); got.State != "open" || got.ResolveOnDeploySince != nil {
		t.Fatalf("after the recurrence: %+v, want open and not asking", got)
	}

	t.Run("cancelling, resolving by hand and a resolved Incident", func(t *testing.T) {
		other := incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Login errors"}
		var inc db.Incident
		if err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
			var err error
			inc, err = incidents.Open(f.ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, f.ctx, tx), Source: other, ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, AppName: "storefront",
				Environment: "production", StartedAt: time.Now().UTC(),
			})
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := incidents.CancelResolveOnDeploy(f.ctx, q, inc.ID, ada); !errors.Is(err, incidents.ErrState) {
			t.Fatalf("cancelling without asking = %v, want ErrState", err)
		}
		if _, err := incidents.RequestResolveOnDeploy(f.ctx, q, inc.ID, ada); err != nil {
			t.Fatal(err)
		}
		if _, err := incidents.CancelResolveOnDeploy(f.ctx, q, inc.ID, ada); err != nil {
			t.Fatal(err)
		}
		if got := get(t, inc.ID); got.ResolveOnDeploySince != nil {
			t.Fatalf("after cancelling: %+v", got)
		}
		kinds := []string{}
		for _, e := range timeline(t, inc.ID) {
			kinds = append(kinds, e.Kind)
		}
		if want := []string{"opened", "alert_joined", "resolve_on_deploy", "resolve_on_deploy_cancelled"}; !slices.Equal(kinds, want) {
			t.Fatalf("timeline = %v, want %v", kinds, want)
		}

		if _, err := incidents.RequestResolveOnDeploy(f.ctx, q, inc.ID, ada); err != nil {
			t.Fatal(err)
		}
		if _, err := incidents.Resolve(f.ctx, q, inc.ID, ada); err != nil {
			t.Fatal(err)
		}
		if got := get(t, inc.ID); got.State != "resolved" || got.ResolveOnDeploySince != nil {
			t.Fatalf("after resolving by hand: %+v, want the request cleared", got)
		}
		if _, err := incidents.RequestResolveOnDeploy(f.ctx, q, inc.ID, ada); !errors.Is(err, incidents.ErrState) {
			t.Fatalf("asking on a resolved Incident = %v, want ErrState", err)
		}
	})
}
