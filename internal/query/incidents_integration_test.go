//go:build integration

package query_test

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
)

type apiIncident struct {
	ID          string `json:"id"`
	Ref         int    `json:"ref"`
	Reference   string `json:"reference"`
	Title       string `json:"title"`
	State       string `json:"state"`
	Severity    string `json:"severity"`
	Environment string `json:"environment"`
	Apps        []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"apps"`
	ResolvedAt *time.Time `json:"resolved_at"`
	Alerts     []struct {
		State  string `json:"state"`
		Source struct {
			Kind string  `json:"kind"`
			ID   *string `json:"id"`
			Name string  `json:"name"`
		} `json:"source"`
		Scope struct {
			AppID       *string `json:"app_id"`
			Environment string  `json:"environment"`
		} `json:"scope"`
	} `json:"alerts"`
	Timeline []struct {
		Kind  string `json:"kind"`
		Actor struct {
			Kind  string `json:"kind"`
			Label string `json:"label"`
		} `json:"actor"`
	} `json:"timeline"`
}

type apiIncidents struct {
	Incidents  []apiIncident `json:"incidents"`
	NextCursor string        `json:"next_cursor"`
}

func (l apiIncidents) refs() []int {
	out := []int{}
	for _, i := range l.Incidents {
		out = append(out, i.Ref)
	}
	return out
}

func (i apiIncident) timelineKinds() []string {
	out := []string{}
	for _, e := range i.Timeline {
		out = append(out, e.Kind)
	}
	return out
}

// testIncidentsAPI reads the Incidents TestAlertsAPI's rule raised (INC-1 to
// INC-3 resolved, 10 days, 3 hours and 2 hours ago, and INC-4 open) through
// the API as a member and as the read key, with another project's Incidents
// in the database. It returns the checks to run once the rule is deleted.
func testIncidentsAPI(t *testing.T, ctx context.Context,
	do func(method, path string, user uuid.UUID, body, out any) int, expect func(want, got int, what string),
	pool *pgxpool.Pool, base string, seed, other bootstrap.Result, member, outsider uuid.UUID) func() {
	t.Helper()
	q := db.New(pool)
	now := time.Now().UTC()

	// The other project has Incidents of its own, numbered from INC-1 too.
	for _, title := range []string{"Invoice errors", "Invoice latency"} {
		alert := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, $2)`, alert, now); err != nil {
			t.Fatal(err)
		}
		if _, err := incidents.Open(ctx, q, incidents.Alert{
			ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: title},
			ProjectID: other.ProjectID, AppID: other.AppID, AppName: "Invoices", Environment: "production", StartedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}

	list := func(user uuid.UUID, query url.Values) apiIncidents {
		t.Helper()
		var l apiIncidents
		expect(http.StatusOK, do(http.MethodGet, base+"/incidents?"+query.Encode(), user, nil, &l), "list incidents "+query.Encode())
		return l
	}
	check := func(what string, got apiIncidents, want ...int) {
		t.Helper()
		if !slices.Equal(got.refs(), want) {
			t.Fatalf("%s: refs = %v, want %v", what, got.refs(), want)
		}
	}

	// Unresolved first, then newest first; the read key reads the same.
	all := list(member, nil)
	check("member", all, 4, 3, 2, 1)
	check("read key", list(uuid.Nil, nil), 4, 3, 2, 1)
	top := all.Incidents[0]
	if top.Reference != "INC-4" || top.State != "open" || top.Severity != "medium" || top.Environment != "production" || top.ResolvedAt != nil ||
		top.Title != "Slow checkout on Storefront · production" || len(top.Apps) != 1 || top.Apps[0].ID != seed.AppID.String() || top.Apps[0].Name != "Storefront" {
		t.Fatalf("INC-4 = %+v", top)
	}
	if last := all.Incidents[3]; last.State != "resolved" || last.ResolvedAt == nil {
		t.Fatalf("INC-1 = %+v", last)
	}

	// Each filter.
	check("state open", list(member, url.Values{"state": {"open"}}), 4)
	check("state resolved", list(member, url.Values{"state": {"resolved"}}), 3, 2, 1)
	check("states open and resolved", list(member, url.Values{"state": {"open", "resolved"}}), 4, 3, 2, 1)
	check("state acknowledged", list(member, url.Values{"state": {"acknowledged"}}))
	check("environment", list(member, url.Values{"environment": {"production"}}), 4, 3, 2, 1)
	check("other environment", list(member, url.Values{"environment": {"staging"}}))
	check("app", list(member, url.Values{"app": {seed.AppID.String()}}), 4, 3, 2, 1)
	check("other app", list(member, url.Values{"app": {uuid.NewString()}}))
	check("from", list(member, url.Values{"from": {now.Add(-5 * time.Hour).Format(time.RFC3339)}}), 4, 3, 2)
	check("to", list(member, url.Values{"to": {now.Add(-150 * time.Minute).Format(time.RFC3339)}}), 2, 1)
	check("from and to", list(member, url.Values{
		"from": {now.Add(-5 * time.Hour).Format(time.RFC3339)}, "to": {now.Add(-150 * time.Minute).Format(time.RFC3339)},
	}), 2)

	// Pages.
	p1 := list(member, url.Values{"limit": {"3"}})
	check("page 1", p1, 4, 3, 2)
	if p1.NextCursor == "" {
		t.Fatal("page 1 has no next_cursor")
	}
	p2 := list(member, url.Values{"limit": {"3"}, "cursor": {p1.NextCursor}})
	check("page 2", p2, 1)
	if p2.NextCursor != "" {
		t.Errorf("last page has next_cursor %q", p2.NextCursor)
	}
	expect(http.StatusUnprocessableEntity, do(http.MethodGet, base+"/incidents?cursor=!!", member, nil, nil), "bad cursor")

	// Open count for the badge.
	var count struct {
		Open int64 `json:"open"`
	}
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents/open-count", uuid.Nil, nil, &count), "open count")
	if count.Open != 1 {
		t.Fatalf("open count = %d, want 1", count.Open)
	}

	// Detail: Alerts and Timeline, from the read key too.
	var open, done apiIncident
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents/4", uuid.Nil, nil, &open), "incident 4")
	if len(open.Alerts) != 1 || open.Alerts[0].State != "triggered" || open.Alerts[0].Source.Kind != "rule" ||
		open.Alerts[0].Source.ID == nil || open.Alerts[0].Source.Name != "Slow checkout" ||
		open.Alerts[0].Scope.AppID == nil || *open.Alerts[0].Scope.AppID != seed.AppID.String() || open.Alerts[0].Scope.Environment != "production" {
		t.Fatalf("INC-4 alerts = %+v", open.Alerts)
	}
	if want := []string{"opened", "alert_joined"}; !slices.Equal(open.timelineKinds(), want) {
		t.Fatalf("INC-4 timeline = %v, want %v", open.timelineKinds(), want)
	}
	// A rule's own Incidents: the ones its Alerts joined.
	rule := *open.Alerts[0].Source.ID
	check("rule", list(member, url.Values{"rule": {rule}}), 4, 3, 2, 1)
	check("rule and state", list(member, url.Values{"rule": {rule}, "state": {"open"}}), 4)
	check("another rule", list(member, url.Values{"rule": {uuid.NewString()}}))
	expect(http.StatusUnprocessableEntity, do(http.MethodGet, base+"/incidents?rule=nope", member, nil, nil), "rule must be an id")

	expect(http.StatusOK, do(http.MethodGet, base+"/incidents/1", member, nil, &done), "incident 1")
	if want := []string{"opened", "alert_joined", "alert_resolved", "resolved"}; !slices.Equal(done.timelineKinds(), want) || done.Reference != "INC-1" {
		t.Fatalf("INC-1 = %+v, timeline %v", done, done.timelineKinds())
	}
	if done.Timeline[0].Actor.Kind != "rule" || done.Timeline[0].Actor.Label != "Slow checkout" || done.Timeline[3].Actor.Kind != "system" {
		t.Errorf("INC-1 actors = %+v", done.Timeline)
	}
	expect(http.StatusNotFound, do(http.MethodGet, base+"/incidents/99", member, nil, nil), "unknown ref")

	// Another project's Incidents are never returned: its INC-1 and INC-2 are
	// not this project's, whoever asks.
	for _, i := range all.Incidents {
		if i.Title == "Invoice errors" || i.Title == "Invoice latency" {
			t.Fatalf("another project's incident in the list: %+v", i)
		}
	}
	if done.Title == "Invoice errors" {
		t.Fatalf("INC-1 is the other project's: %+v", done)
	}

	// Strangers learn nothing.
	expect(http.StatusNotFound, do(http.MethodGet, base+"/incidents", outsider, nil, nil), "outsider lists incidents")
	expect(http.StatusNotFound, do(http.MethodGet, base+"/incidents/open-count", outsider, nil, nil), "outsider counts incidents")
	expect(http.StatusNotFound, do(http.MethodGet, base+"/incidents/4", outsider, nil, nil), "outsider reads an incident")

	return func() {
		t.Helper()
		var after apiIncident
		expect(http.StatusOK, do(http.MethodGet, base+"/incidents/4", member, nil, &after), "incident 4 after the rule is deleted")
		if after.State != "resolved" || after.ResolvedAt == nil {
			t.Fatalf("INC-4 after rule delete = %+v", after)
		}
		if len(after.Alerts) != 1 || after.Alerts[0].State != "resolved" || after.Alerts[0].Source.ID != nil || after.Alerts[0].Source.Name != "Slow checkout" {
			t.Fatalf("INC-4 alerts after rule delete = %+v", after.Alerts)
		}
		if want := []string{"opened", "alert_joined", "alert_resolved", "resolved"}; !slices.Equal(after.timelineKinds(), want) || after.Timeline[2].Actor.Kind != "system" {
			t.Fatalf("INC-4 timeline after rule delete = %+v", after.Timeline)
		}
		expect(http.StatusOK, do(http.MethodGet, base+"/incidents/open-count", member, nil, &count), "open count after rule delete")
		if count.Open != 0 {
			t.Fatalf("open count after rule delete = %d", count.Open)
		}
	}
}
