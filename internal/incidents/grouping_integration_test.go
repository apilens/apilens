//go:build integration

package incidents_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/testutil"
)

// TestRecentAlertsJoinOnlyByTheirSignal: inside the join window a latency
// Alert opens its own Incident beside an open failure Incident, a failure on
// another endpoint joins the failure Incident, and a traffic Alert, which can
// explain either, joins an open one.
func TestRecentAlertsJoinOnlyByTheirSignal(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "chat", AppSlug: "api", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	t0 := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	place := func(key string, signal incidents.Signal, endpoint string, m int) (db.Incident, incidents.Placement) {
		t.Helper()
		var inc db.Incident
		var placed incidents.Placement
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			inc, placed, err = incidents.Place(ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, ctx, tx), Source: incidents.Source{Kind: incidents.SourceDetector, Key: key, Name: key}, Signal: signal,
				ProjectID: seed.ProjectID, AppID: seed.AppID, AppName: "api", Environment: "production", Endpoint: endpoint,
				StartedAt: t0.Add(time.Duration(m) * time.Minute),
			})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc, placed
	}

	failing, _ := place("error_burn", incidents.SignalFailure, "POST /uploads/sign", 0)
	slow, placed := place("latency_regression", incidents.SignalLatency, "POST /chats/{id}/messages", 3)
	if placed != incidents.Opened || slow.ID == failing.ID {
		t.Fatalf("latency Alert: placement %v on %s, want its own Incident beside %s", placed, slow.ID, failing.ID)
	}
	if inc, placed := place("error_burn", incidents.SignalFailure, "GET /chats", 4); placed != incidents.Joined || inc.ID != failing.ID {
		t.Errorf("failure on another endpoint: placement %v on %s, want it joined to %s", placed, inc.ID, failing.ID)
	}
	if inc, placed := place("traffic_drop", incidents.SignalAny, "GET /users", 5); placed != incidents.Joined || (inc.ID != failing.ID && inc.ID != slow.ID) {
		t.Errorf("traffic Alert: placement %v on %s, want it joined to an open Incident", placed, inc.ID)
	}
	var signal string
	if err := pool.QueryRow(ctx, `SELECT signal FROM incidents WHERE id = $1`, slow.ID).Scan(&signal); err != nil || signal != "latency" {
		t.Errorf("latency Incident signal = %q (%v), want latency", signal, err)
	}
}

// TestFlappingIncidentReturnsOnAnyEndpointItHeld: a quieted Incident whose
// Alerts come back on another of its endpoints first reopens, still quiet,
// instead of opening a new Incident that notifies everyone again.
func TestFlappingIncidentReturnsOnAnyEndpointItHeld(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "chat", AppSlug: "api", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	t0 := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	place := func(endpoint string, m int) (db.Incident, incidents.Placement) {
		t.Helper()
		var inc db.Incident
		var placed incidents.Placement
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			var err error
			inc, placed, err = incidents.Place(ctx, db.New(tx), incidents.Alert{
				ID: insertAlert(t, ctx, tx), Source: incidents.Source{Kind: incidents.SourceDetector, Key: "client_error_burst", Name: "Client error burst"},
				Signal: incidents.SignalFailure, ProjectID: seed.ProjectID, AppID: seed.AppID, AppName: "api", Environment: "production",
				Endpoint: endpoint, StartedAt: t0.Add(time.Duration(m) * time.Minute),
			})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc, placed
	}

	first, _ := place("GET /chats", 0)
	if inc, placed := place("GET /chats/unread-total", 1); placed != incidents.Joined || inc.ID != first.ID {
		t.Fatalf("second endpoint: placement %v on %s, want it joined to %s", placed, inc.ID, first.ID)
	}
	if _, err := pool.Exec(ctx, `UPDATE incidents SET quiet = true, state = 'resolved', resolved_at = $2 WHERE id = $1`, first.ID, t0.Add(16*time.Minute)); err != nil {
		t.Fatal(err)
	}
	inc, placed := place("GET /chats/unread-total", 19)
	if placed != incidents.Reopened || inc.ID != first.ID {
		t.Fatalf("return on the second endpoint: placement %v on %s, want %s reopened", placed, inc.ID, first.ID)
	}
	if !inc.Quiet {
		t.Error("the reopened Incident lost its quiet")
	}
	if inc, placed := place("GET /chats/unread-total", 60); placed != incidents.Joined || inc.ID != first.ID {
		t.Errorf("while open, an Alert it held joins whatever its age: placement %v on %s", placed, inc.ID)
	}
}
