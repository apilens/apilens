//go:build integration

package incidents_test

import (
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
)

const pyOther = "Traceback (most recent call last):\n" +
	"  File \"/app/jobs/sweep.py\", line 7, in sweep\n    run()\n" +
	"KeyError: 'sweep'"

// openFor opens an Incident of one app of the fixture's project.
func (f *originFixture) openFor(t *testing.T, app uuid.UUID, name string) db.Incident {
	t.Helper()
	var inc db.Incident
	err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
		var err error
		inc, err = incidents.Open(f.ctx, db.New(tx), incidents.Alert{
			ID: insertAlert(t, f.ctx, tx), Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: name + " errors"},
			ProjectID: f.seed.ProjectID, AppID: app, AppName: name, Environment: "production", StartedAt: f.started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return inc
}

// recapture runs a refresh one capture interval later.
func (f *originFixture) recapture(t *testing.T) {
	t.Helper()
	f.clock = f.clock.Add(incidents.EvidenceEvery)
	f.capture(t)
}

func (f *originFixture) links(t *testing.T, id uuid.UUID) []incidents.LinkedIncident {
	t.Helper()
	l, err := incidents.LoadLinks(f.ctx, f.pool, id)
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func (f *originFixture) timelineKinds(t *testing.T, id uuid.UUID, kind string) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM incident_timeline WHERE incident_id = $1 AND kind = $2`, id, kind).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// TestOriginLinks: an Incident whose Origin is another app links to that
// app's open Incident, and the two stay separate (ADR 0020).
func TestOriginLinks(t *testing.T) {
	// chattyCascade is Chatty failing because Payments does, the top Issue of
	// Payments being a different one from its Incident's Cause.
	chattyCascade := func(f *originFixture) {
		f.cascade(t, 6, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 500, `{"message":"sweep failed"}`})
	}

	t.Run("Chatty links to Payments' Incident, which lists Chatty's, and the code row shows its Cause", func(t *testing.T) {
		f := newOriginFixture(t)
		chattyCascade(f)
		f.cascade(t, 2, hop{f.payments, "/refund", 500, `{"message":"card declined"}`})
		f.exceptionsIn(t, f.payments, "/charge", pyOther, 0)
		cause, _ := f.exceptionsIn(t, f.payments, "/refund", pyCharge, 0)
		chatty, payments := f.openFor(t, f.chatty, "Chatty"), f.openFor(t, f.payments, "Payments")
		f.setCause(t, payments.ID, cause)
		f.capture(t)
		f.recapture(t)

		d := f.evidence(t, chatty.ID, 0).Diagnosis
		want := "Payments (" + incidents.Reference(payments.Ref) + ")"
		if d.Origin.State != incidents.DiagnosisFound || !strings.Contains(d.Origin.Reason, want) {
			t.Fatalf("origin = %+v, want it to name %q", d.Origin, want)
		}
		if lines := d.Lines(); len(lines) == 0 || !strings.HasPrefix(lines[0], "Likely origin: ") || !strings.Contains(lines[0], want) {
			t.Fatalf("lines = %v", lines)
		}
		if !strings.Contains(d.Code.Reason, "charge.py:42") || strings.Contains(d.Code.Reason, "sweep.py") {
			t.Fatalf("code = %+v, want Payments' Incident's Cause, not the top Issue", d.Code)
		}

		up := f.links(t, chatty.ID)
		if len(up) != 1 || up[0].ID != payments.ID || up[0].Kind != incidents.LinkOrigin || up[0].Direction != incidents.LinkToOrigin || up[0].Reference != incidents.Reference(payments.Ref) {
			t.Fatalf("Chatty's links = %+v, want the origin link to Payments' Incident", up)
		}
		down := f.links(t, payments.ID)
		if len(down) != 1 || down[0].ID != chatty.ID || down[0].Kind != incidents.LinkOrigin || down[0].Direction != incidents.LinkAffects {
			t.Fatalf("Payments' links = %+v, want Chatty's Incident in its affects", down)
		}
		for _, id := range []uuid.UUID{chatty.ID, payments.ID} {
			if n := f.timelineKinds(t, id, "origin_linked"); n != 1 {
				t.Fatalf("incident %s has %d link entries, want 1 (a refresh must not repeat it)", id, n)
			}
		}
		if got := f.evidence(t, payments.ID, 0).Links; len(got) != 1 || got[0].ID != chatty.ID {
			t.Fatalf("Payments' Evidence links = %+v", got)
		}
	})

	t.Run("an Origin with no Incident is named and gets none", func(t *testing.T) {
		f := newOriginFixture(t)
		chattyCascade(f)
		chatty := f.openFor(t, f.chatty, "Chatty")
		f.capture(t)

		d := f.evidence(t, chatty.ID, 0).Diagnosis
		if o := originOf(t, *d); o.AppID != f.payments || strings.Contains(d.Origin.Reason, "INC-") {
			t.Fatalf("origin = %+v / %+v, want Payments with no Incident", d.Origin, o)
		}
		if l := f.links(t, chatty.ID); len(l) != 0 {
			t.Fatalf("links = %+v, want none", l)
		}
		var n int
		if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM incidents WHERE project_id = $1`, f.seed.ProjectID).Scan(&n); err != nil || n != 1 {
			t.Fatalf("%d incidents (%v), want only Chatty's", n, err)
		}
	})

	t.Run("a link formed while open survives in the frozen Evidence", func(t *testing.T) {
		f := newOriginFixture(t)
		chattyCascade(f)
		chatty, payments := f.openFor(t, f.chatty, "Chatty"), f.openFor(t, f.payments, "Payments")
		f.capture(t)
		f.resolve(t, chatty.ID)
		f.resolve(t, payments.ID)
		f.recapture(t)

		v := f.evidence(t, chatty.ID, 0)
		if !v.Frozen || len(v.Links) != 1 || v.Links[0].ID != payments.ID || v.Links[0].Direction != incidents.LinkToOrigin {
			t.Fatalf("frozen view = frozen %v, links %+v, want the link to Payments' Incident", v.Frozen, v.Links)
		}
		if l := f.links(t, chatty.ID); len(l) != 1 {
			t.Fatalf("links after resolve = %+v, want the link kept", l)
		}
	})

	t.Run("each Incident keeps its own state and its notifications", func(t *testing.T) {
		f := newOriginFixture(t)
		chattyCascade(f)
		chatty, payments := f.openFor(t, f.chatty, "Chatty"), f.openFor(t, f.payments, "Payments")
		f.capture(t)
		f.resolve(t, payments.ID)

		var state string
		if err := f.pool.QueryRow(f.ctx, `SELECT state FROM incidents WHERE id = $1`, chatty.ID).Scan(&state); err != nil || state != "open" {
			t.Fatalf("Chatty's state = %q (%v), want open: resolving the Origin must not resolve it", state, err)
		}
		if n := f.timelineKinds(t, chatty.ID, "not_notified") + f.timelineKinds(t, chatty.ID, "mute_active"); n != 0 {
			t.Fatalf("linking suppressed Chatty's notifications (%d entries)", n)
		}
	})

	t.Run("a resolved Origin Incident is not linked", func(t *testing.T) {
		f := newOriginFixture(t)
		chattyCascade(f)
		chatty, payments := f.openFor(t, f.chatty, "Chatty"), f.openFor(t, f.payments, "Payments")
		f.resolve(t, payments.ID)
		f.capture(t)
		if l := f.links(t, chatty.ID); len(l) != 0 {
			t.Fatalf("links = %+v, want none to a resolved Incident", l)
		}
	})

	t.Run("a Dependency Origin writes no link", func(t *testing.T) {
		f := newOriginFixture(t)
		f.viaChatty(t, repeat(6, dependencyCall{"https://api.stripe.com/v1/charges", 503, "error"})...)
		f.openFor(t, f.payments, "Payments")
		inc := f.openIncident(t, "", 0)
		f.capture(t)

		d := f.evidence(t, inc.ID, 0).Diagnosis
		if o := originOf(t, *d); !o.Dependency || strings.Contains(d.Origin.Reason, "INC-") {
			t.Fatalf("origin = %+v / %+v, want a Dependency with no Incident", d.Origin, o)
		}
		if l := f.links(t, inc.ID); len(l) != 0 {
			t.Fatalf("links = %+v, want none for a Dependency", l)
		}
		if n := f.timelineKinds(t, inc.ID, "origin_linked"); n != 0 {
			t.Fatalf("%d origin_linked entries, want none", n)
		}
	})
}
