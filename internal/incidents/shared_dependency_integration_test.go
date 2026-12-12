//go:build integration

package incidents_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/pipeline"
)

const stripeCharges = "https://api.stripe.com/v1/charges"

// stripeFailures records one trace per consumer ("" is anonymous) in which the
// app answers 502 because its outbound call to Stripe returned 503.
func (f *originFixture) stripeFailures(t *testing.T, app uuid.UUID, env string, at time.Time, consumers ...string) {
	t.Helper()
	var requests []pipeline.RequestRow
	var spans []pipeline.SpanRow
	for _, consumer := range consumers {
		f.seq++
		trace := fmt.Sprintf("%032x", f.seq)
		server, call := fmt.Sprintf("%016x", f.seq*100), fmt.Sprintf("%016x", f.seq*100+1)
		r := f.request(at, "POST", "/orders", 502, 40, consumer)
		r.AppID, r.Environment, r.TraceID, r.SpanID = app, env, trace, server
		if consumer == "" {
			r.ConsumerName = ""
		}
		requests = append(requests, r)
		spans = append(spans,
			pipeline.SpanRow{
				ProjectID: f.seed.ProjectID, AppID: app, Environment: env, Timestamp: at, TraceID: trace, SpanID: server,
				Name: "POST /orders", Kind: "server", DurationMs: 40, Status: "error", StatusCode: 502, Attributes: map[string]string{},
			},
			pipeline.SpanRow{
				ProjectID: f.seed.ProjectID, AppID: app, Environment: env, Timestamp: at, TraceID: trace, SpanID: call,
				ParentSpanID: server, Name: "POST", Kind: "http", DurationMs: 30, Status: "error", StatusCode: 503,
				Attributes: map[string]string{"http.url": stripeCharges},
			})
	}
	f.insert(t, requests...)
	f.insertSpans(t, spans...)
}

// openIn opens an Incident of an app in an environment, started at a time.
func (f *originFixture) openIn(t *testing.T, app uuid.UUID, name, env string, started time.Time) db.Incident {
	t.Helper()
	var inc db.Incident
	err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
		var err error
		inc, err = incidents.Open(f.ctx, db.New(tx), incidents.Alert{
			ID: insertAlert(t, f.ctx, tx), Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: name + " errors"},
			ProjectID: f.seed.ProjectID, AppID: app, AppName: name, Environment: env, StartedAt: started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return inc
}

func (f *originFixture) sharedWith(t *testing.T, id uuid.UUID) []incidents.LinkedIncident {
	t.Helper()
	var out []incidents.LinkedIncident
	for _, l := range f.links(t, id) {
		if l.Kind == incidents.LinkSharedDependency {
			out = append(out, l)
		}
	}
	return out
}

// TestSharedDependencyLinks: Incidents of one project and environment that
// overlap in time and share a Dependency Origin list each other (ADR 0020).
func TestSharedDependencyLinks(t *testing.T) {
	t.Run("two apps failing on Stripe list each other and the combined Consumers count each once", func(t *testing.T) {
		f := newOriginFixture(t)
		at := f.started.Add(time.Minute)
		f.stripeFailures(t, f.chatty, "production", at, "c1", "c2", "")
		f.stripeFailures(t, f.payments, "production", at, "c2", "c3", "")
		chatty, orders := f.openFor(t, f.chatty, "Chatty"), f.openFor(t, f.payments, "Orders")
		f.capture(t)

		for _, p := range []struct{ of, other db.Incident }{{chatty, orders}, {orders, chatty}} {
			got := f.sharedWith(t, p.of.ID)
			if len(got) != 1 || got[0].ID != p.other.ID || got[0].Direction != incidents.LinkPeer || got[0].Reference != incidents.Reference(p.other.Ref) {
				t.Fatalf("links of %s = %+v, want the shared_dependency peer %s", incidents.Reference(p.of.Ref), got, incidents.Reference(p.other.Ref))
			}
			v := f.evidence(t, p.of.ID, 0)
			if len(v.Links) != 1 || v.Links[0].ID != p.other.ID {
				t.Fatalf("evidence links = %+v, want the peer", v.Links)
			}
			sd := v.Diagnosis.SharedDependency
			if sd == nil || sd.Host != "api.stripe.com" || sd.Incidents != 2 || sd.Consumers != 3 || sd.Anonymous.Failures != 2 {
				t.Fatalf("shared dependency = %+v, want api.stripe.com across 2 Incidents with 3 Consumers (c2 once) and 2 anonymous failures", sd)
			}
		}
		if n := len(f.links(t, chatty.ID)); n != 1 {
			t.Fatalf("%d links, want the pair stored once", n)
		}
		var rows int
		if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM incident_links WHERE kind = 'shared_dependency'`).Scan(&rows); err != nil || rows != 1 {
			t.Fatalf("%d shared_dependency rows (%v), want 1", rows, err)
		}
	})

	t.Run("an Incident alone on a Dependency has no shared dependency", func(t *testing.T) {
		f := newOriginFixture(t)
		f.stripeFailures(t, f.chatty, "production", f.started.Add(time.Minute), "c1")
		chatty := f.openFor(t, f.chatty, "Chatty")
		f.capture(t)

		if got := f.sharedWith(t, chatty.ID); len(got) != 0 {
			t.Fatalf("links = %+v, want none", got)
		}
		if sd := f.evidence(t, chatty.ID, 0).Diagnosis.SharedDependency; sd != nil {
			t.Fatalf("shared dependency = %+v, want none", sd)
		}
	})

	t.Run("different environments are not linked", func(t *testing.T) {
		f := newOriginFixture(t)
		at := f.started.Add(time.Minute)
		f.stripeFailures(t, f.chatty, "production", at, "c1")
		f.stripeFailures(t, f.payments, "staging", at, "c2")
		chatty := f.openFor(t, f.chatty, "Chatty")
		orders := f.openIn(t, f.payments, "Orders", "staging", f.started)
		f.capture(t)

		for _, id := range []uuid.UUID{chatty.ID, orders.ID} {
			if got := f.sharedWith(t, id); len(got) != 0 {
				t.Fatalf("links = %+v, want none across environments", got)
			}
		}
	})

	t.Run("Incidents that do not overlap are not linked", func(t *testing.T) {
		f := newOriginFixture(t)
		early := f.openFor(t, f.chatty, "Chatty")
		if _, err := f.pool.Exec(f.ctx, `UPDATE incidents SET state = 'resolved', resolved_at = $2 WHERE id = $1`, early.ID, f.started.Add(10*time.Minute)); err != nil {
			t.Fatal(err)
		}
		lateStart := f.started.Add(20 * time.Minute)
		f.stripeFailures(t, f.chatty, "production", f.started.Add(5*time.Minute), "c1")
		f.stripeFailures(t, f.payments, "production", lateStart.Add(time.Minute), "c2")
		late := f.openIn(t, f.payments, "Orders", "production", lateStart)
		f.capture(t)

		for _, id := range []uuid.UUID{early.ID, late.ID} {
			if got := f.sharedWith(t, id); len(got) != 0 {
				t.Fatalf("links = %+v, want none without overlap", got)
			}
		}
	})

	t.Run("the links and combined Consumers are kept once resolved", func(t *testing.T) {
		f := newOriginFixture(t)
		at := f.started.Add(time.Minute)
		f.stripeFailures(t, f.chatty, "production", at, "c1")
		f.stripeFailures(t, f.payments, "production", at, "c2")
		chatty, orders := f.openFor(t, f.chatty, "Chatty"), f.openFor(t, f.payments, "Orders")
		f.capture(t)
		f.resolve(t, chatty.ID)
		f.resolve(t, orders.ID)
		f.recapture(t)

		v := f.evidence(t, chatty.ID, 0)
		if !v.Frozen || len(v.Links) != 1 || v.Links[0].ID != orders.ID || v.Diagnosis.SharedDependency == nil || v.Diagnosis.SharedDependency.Consumers != 2 {
			t.Fatalf("frozen = %v, links = %+v, shared = %+v, want the peer and 2 Consumers kept", v.Frozen, v.Links, v.Diagnosis.SharedDependency)
		}
		if got := f.sharedWith(t, chatty.ID); len(got) != 1 {
			t.Fatalf("links after resolve = %+v, want kept", got)
		}
	})
}
