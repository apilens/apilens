//go:build integration

package incidents_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/testutil"
)

// TestRespond works an Incident the way a person does, against real
// Postgres: every action leaves a Timeline entry naming its actor, an
// acknowledged Incident still resolves on its own, a hand resolve with an
// Alert still firing sticks, and an edited title is never regenerated.
func TestRespond(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	ada := incidents.Actor{UserID: uuid.New(), Label: "Ada"}
	bob := incidents.Actor{UserID: uuid.New(), Label: "Bob"}
	for _, u := range []incidents.Actor{ada, bob} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES ($1, $2)`, u.UserID, u.Label+"@example.com"); err != nil {
			t.Fatal(err)
		}
	}
	q := db.New(pool)
	openIncident := func(t *testing.T) (db.Incident, uuid.UUID) {
		t.Helper()
		var inc db.Incident
		var alert uuid.UUID
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			alert = insertAlert(t, ctx, tx)
			var err error
			inc, err = incidents.Open(ctx, db.New(tx), incidents.Alert{
				ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout 5xx"},
				ProjectID: seed.ProjectID, AppID: seed.AppID, AppName: "storefront", Environment: "production", StartedAt: time.Now().UTC(),
			})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc, alert
	}
	get := func(t *testing.T, id uuid.UUID) db.Incident {
		t.Helper()
		var inc db.Incident
		if err := pool.QueryRow(ctx, `SELECT id, state, resolved_at, title, title_edited, assignee_id FROM incidents WHERE id = $1`, id).
			Scan(&inc.ID, &inc.State, &inc.ResolvedAt, &inc.Title, &inc.TitleEdited, &inc.AssigneeID); err != nil {
			t.Fatal(err)
		}
		return inc
	}
	timeline := func(t *testing.T, id uuid.UUID) []db.IncidentTimeline {
		t.Helper()
		rows, err := q.ListIncidentTimeline(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}
	kinds := func(rows []db.IncidentTimeline) []string {
		out := []string{}
		for _, r := range rows {
			out = append(out, r.Kind)
		}
		return out
	}
	resolveAlert := func(t *testing.T, inc db.Incident, alert uuid.UUID) {
		t.Helper()
		ended := time.Now().UTC()
		if _, err := pool.Exec(ctx, `UPDATE alert_events SET state = 'resolved', ended_at = $2 WHERE id = $1`, alert, ended); err != nil {
			t.Fatal(err)
		}
		err := incidents.AlertResolved(ctx, q, db.AlertEvent{ID: alert, IncidentID: &inc.ID, EndedAt: &ended, SourceName: "Checkout 5xx"}, incidents.ActorRule)
		if err != nil {
			t.Fatal(err)
		}
	}

	// resolveQuiet runs the sweep that resolves Incidents clear for long enough.
	resolveQuiet := func(t *testing.T) {
		t.Helper()
		if _, err := incidents.ResolveQuiet(ctx, q, time.Now().UTC().Add(incidents.AutoResolveAfter+time.Minute)); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("acknowledge names who did it, once", func(t *testing.T) {
		inc, _ := openIncident(t)
		got, err := incidents.Acknowledge(ctx, q, inc.ID, ada)
		if err != nil || got.State != "acknowledged" {
			t.Fatalf("Acknowledge = %+v, %v", got, err)
		}
		last := timeline(t, inc.ID)[2]
		if last.Kind != "acknowledged" || last.ActorKind != "user" || last.ActorUserID == nil || *last.ActorUserID != ada.UserID || last.ActorLabel != "Ada" {
			t.Fatalf("entry = %+v", last)
		}
		if _, err := incidents.Acknowledge(ctx, q, inc.ID, bob); !errors.Is(err, incidents.ErrState) {
			t.Fatalf("second Acknowledge error = %v, want ErrState", err)
		}
	})

	t.Run("an acknowledged Incident still resolves on its own", func(t *testing.T) {
		inc, alert := openIncident(t)
		if _, err := incidents.Acknowledge(ctx, q, inc.ID, ada); err != nil {
			t.Fatal(err)
		}
		resolveAlert(t, inc, alert)
		if got := get(t, inc.ID); got.State != "acknowledged" {
			t.Fatalf("right after the Alert resolved: %+v, want it still acknowledged", got)
		}
		resolveQuiet(t)
		if got := get(t, inc.ID); got.State != "resolved" || got.ResolvedAt == nil {
			t.Fatalf("after the quiet period: %+v", got)
		}
		if want := []string{"opened", "alert_joined", "acknowledged", "alert_resolved", "resolved"}; !slices.Equal(kinds(timeline(t, inc.ID)), want) {
			t.Fatalf("timeline = %v, want %v", kinds(timeline(t, inc.ID)), want)
		}
	})

	t.Run("resolve and reopen by hand", func(t *testing.T) {
		inc, alert := openIncident(t)
		resolveAlert(t, inc, alert)
		resolveQuiet(t)
		if _, err := incidents.Resolve(ctx, q, inc.ID, ada); !errors.Is(err, incidents.ErrState) {
			t.Fatalf("Resolve of a resolved Incident error = %v, want ErrState", err)
		}
		got, err := incidents.Reopen(ctx, q, inc.ID, bob)
		if err != nil || got.State != "open" || got.ResolvedAt != nil {
			t.Fatalf("Reopen = %+v, %v", got, err)
		}
		if _, err := incidents.Reopen(ctx, q, inc.ID, bob); !errors.Is(err, incidents.ErrState) {
			t.Fatalf("Reopen of an open Incident error = %v, want ErrState", err)
		}
		got, err = incidents.Resolve(ctx, q, inc.ID, ada)
		if err != nil || got.State != "resolved" || got.ResolvedAt == nil {
			t.Fatalf("Resolve = %+v, %v", got, err)
		}
		tl := timeline(t, inc.ID)
		if want := []string{"opened", "alert_joined", "alert_resolved", "resolved", "reopened", "resolved"}; !slices.Equal(kinds(tl), want) {
			t.Fatalf("timeline = %v, want %v", kinds(tl), want)
		}
		if re, res := tl[4], tl[5]; re.ActorLabel != "Bob" || res.ActorLabel != "Ada" || res.ActorKind != "user" {
			t.Fatalf("actors = %+v, %+v", re, res)
		}
	})

	t.Run("resolving by hand while an Alert fires sticks and notes the Alert", func(t *testing.T) {
		inc, alert := openIncident(t)
		if _, err := incidents.Resolve(ctx, q, inc.ID, ada); err != nil {
			t.Fatal(err)
		}
		entry := timeline(t, inc.ID)[2]
		if entry.Kind != "resolved" || entry.ActorKind != "user" || !jsonHas(entry.Payload, alert.String(), "Checkout 5xx") {
			t.Fatalf("entry = %+v, payload %s", entry, entry.Payload)
		}
		resolveAlert(t, inc, alert)
		if got := get(t, inc.ID); got.State != "resolved" {
			t.Fatalf("state after the Alert recovered = %q", got.State)
		}
	})

	t.Run("assign, comment and edit the title", func(t *testing.T) {
		inc, _ := openIncident(t)
		got, err := incidents.Assign(ctx, q, inc.ID, ada, &bob)
		if err != nil || got.AssigneeID == nil || *got.AssigneeID != bob.UserID {
			t.Fatalf("Assign = %+v, %v", got, err)
		}
		if err := incidents.Comment(ctx, q, inc.ID, ada, "  rolling back the deploy  "); err != nil {
			t.Fatal(err)
		}
		if err := incidents.Comment(ctx, q, inc.ID, ada, "   "); !errors.Is(err, incidents.ErrInvalid) {
			t.Fatalf("blank Comment error = %v, want ErrInvalid", err)
		}
		if _, err := incidents.EditTitle(ctx, q, inc.ID, bob, "Checkout is down"); err != nil {
			t.Fatal(err)
		}
		if _, err := incidents.EditTitle(ctx, q, inc.ID, bob, " "); !errors.Is(err, incidents.ErrInvalid) {
			t.Fatalf("blank title error = %v, want ErrInvalid", err)
		}
		got, err = incidents.Assign(ctx, q, inc.ID, ada, nil)
		if err != nil || got.AssigneeID != nil {
			t.Fatalf("unassign = %+v, %v", got, err)
		}
		tl := timeline(t, inc.ID)[2:]
		if want := []string{"assigned", "commented", "title_edited", "assigned"}; !slices.Equal(kinds(tl), want) {
			t.Fatalf("timeline = %v, want %v", kinds(tl), want)
		}
		if !jsonHas(tl[0].Payload, bob.UserID.String(), "Bob") || !jsonHas(tl[1].Payload, "rolling back the deploy") || !jsonHas(tl[2].Payload, "Checkout is down") {
			t.Fatalf("payloads = %s, %s, %s", tl[0].Payload, tl[1].Payload, tl[2].Payload)
		}
		if tl[1].ActorLabel != "Ada" || tl[2].ActorLabel != "Bob" {
			t.Fatalf("actors = %q, %q", tl[1].ActorLabel, tl[2].ActorLabel)
		}
	})

	t.Run("an edited title survives regeneration", func(t *testing.T) {
		inc, _ := openIncident(t)
		if err := incidents.RegenerateTitle(ctx, q, inc.ID, "Regenerated once"); err != nil {
			t.Fatal(err)
		}
		if got := get(t, inc.ID); got.Title != "Regenerated once" {
			t.Fatalf("generated title = %q", got.Title)
		}
		if _, err := incidents.EditTitle(ctx, q, inc.ID, ada, "Mine"); err != nil {
			t.Fatal(err)
		}
		if err := incidents.RegenerateTitle(ctx, q, inc.ID, "Regenerated again"); err != nil {
			t.Fatal(err)
		}
		if got := get(t, inc.ID); got.Title != "Mine" || !got.TitleEdited {
			t.Fatalf("after regeneration: %+v", got)
		}
	})
}

// jsonHas reports whether every needle appears in the JSON payload.
func jsonHas(payload []byte, needles ...string) bool {
	for _, n := range needles {
		if !strings.Contains(string(payload), n) {
			return false
		}
	}
	return true
}
