//go:build integration

package query_test

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/alerts"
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
	Incidents      []apiIncident `json:"incidents"`
	NextCursor     string        `json:"next_cursor"`
	IngestDegraded bool          `json:"ingest_degraded"`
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
	// A Recurrence links both ways.
	if _, err := pool.Exec(ctx, `UPDATE incidents SET recurrence_of = (SELECT id FROM incidents WHERE project_id = $1 AND ref = 3) WHERE project_id = $1 AND ref = 4`, seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	var recurred, origin struct {
		ReopenCount  int `json:"reopen_count"`
		RecurrenceOf *struct {
			Reference string `json:"reference"`
		} `json:"recurrence_of"`
		Recurrences []struct {
			Reference string `json:"reference"`
		} `json:"recurrences"`
	}
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents/4", member, nil, &recurred), "incident 4 as a recurrence")
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents/3", member, nil, &origin), "incident 3 as the origin")
	if recurred.RecurrenceOf == nil || recurred.RecurrenceOf.Reference != "INC-3" || len(recurred.Recurrences) != 0 ||
		origin.RecurrenceOf != nil || len(origin.Recurrences) != 1 || origin.Recurrences[0].Reference != "INC-4" {
		t.Fatalf("recurrence links: INC-4 = %+v, INC-3 = %+v", recurred, origin)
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
		if after.State != "open" {
			t.Fatalf("INC-4 right after rule delete = %+v, want it open until it has been clear for 10 minutes", after)
		}
		if _, err := incidents.ResolveQuiet(ctx, q, time.Now().UTC().Add(incidents.AutoResolveAfter+time.Minute)); err != nil {
			t.Fatal(err)
		}
		expect(http.StatusOK, do(http.MethodGet, base+"/incidents/4", member, nil, &after), "incident 4 once clear for 10 minutes")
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

// testIncidentRespondAPI works one Incident through the respond actions as an
// Editor (the member), a Viewer, the read key and a stranger. It opens its
// own Incident (INC-5, with an Alert that never resolves) and leaves the
// rest alone.
func testIncidentRespondAPI(t *testing.T, ctx context.Context,
	do func(method, path string, user uuid.UUID, body, out any) int, expect func(want, got int, what string),
	pool *pgxpool.Pool, jobs *fakeJobs, base string, seed bootstrap.Result, member, viewer, outsider uuid.UUID) {
	t.Helper()
	// The assignee picker reads the organization's memberships.
	for user, role := range map[uuid.UUID]string{member: "member", viewer: "viewer"} {
		if _, err := pool.Exec(ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, seed.OrgID, user, role); err != nil {
			t.Fatal(err)
		}
	}
	alert := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, now())`, alert); err != nil {
		t.Fatal(err)
	}
	inc, err := incidents.Open(ctx, db.New(pool), incidents.Alert{
		ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Cart errors"},
		ProjectID: seed.ProjectID, AppID: seed.AppID, AppName: "Storefront", Environment: "live", StartedAt: time.Now().UTC(),
	})
	if err != nil {
		t.Fatal(err)
	}
	// "live" is not one of the project's environments, so it counts as
	// production and its Incident notifies.
	path := base + "/incidents/" + strconv.Itoa(int(inc.Ref))

	type respondEntry struct {
		ID    int64  `json:"id"`
		Kind  string `json:"kind"`
		Actor struct {
			Kind   string  `json:"kind"`
			UserID *string `json:"user_id"`
			Label  string  `json:"label"`
		} `json:"actor"`
		Payload map[string]any `json:"payload"`
	}
	type respondIncident struct {
		Title    string `json:"title"`
		State    string `json:"state"`
		Assignee *struct {
			UserID string `json:"user_id"`
			Name   string `json:"name"`
		} `json:"assignee"`
		Timeline []respondEntry `json:"timeline"`
	}
	read := func() respondIncident {
		t.Helper()
		var got respondIncident
		expect(http.StatusOK, do(http.MethodGet, path, member, nil, &got), "read the incident")
		return got
	}
	last := func(got respondIncident) respondEntry { return got.Timeline[len(got.Timeline)-1] }

	actions := []struct {
		name, method, suffix string
		body                 any
	}{
		{"acknowledge", http.MethodPost, "/acknowledge", nil},
		{"resolve", http.MethodPost, "/resolve", nil},
		{"reopen", http.MethodPost, "/reopen", nil},
		{"resolve on deploy", http.MethodPost, "/resolve-on-deploy", nil},
		{"cancel resolve on deploy", http.MethodDelete, "/resolve-on-deploy", nil},
		{"mute until worse", http.MethodPost, "/quiet", nil},
		{"unmute", http.MethodDelete, "/quiet", nil},
		{"assign", http.MethodPut, "/assignee", map[string]any{"user_id": viewer.String()}},
		{"comment", http.MethodPost, "/comments", map[string]any{"body": "looking"}},
		{"edit title", http.MethodPut, "/title", map[string]any{"title": "Mine"}},
		{"set severity", http.MethodPut, "/severity", map[string]any{"severity": "high"}},
	}
	before := read()
	for _, a := range actions {
		expect(http.StatusForbidden, do(a.method, path+a.suffix, viewer, a.body, nil), "viewer: "+a.name)
		expect(http.StatusUnauthorized, do(a.method, path+a.suffix, uuid.Nil, a.body, nil), "read key: "+a.name)
		expect(http.StatusNotFound, do(a.method, path+a.suffix, outsider, a.body, nil), "outsider: "+a.name)
	}
	if after := read(); after.State != before.State || len(after.Timeline) != len(before.Timeline) || after.Title != before.Title {
		t.Fatalf("refused actions changed the incident: %+v -> %+v", before, after)
	}

	// An Editor acknowledges; the Timeline names them.
	var got respondIncident
	expect(http.StatusOK, do(http.MethodPost, path+"/acknowledge", member, nil, &got), "editor acknowledges")
	if e := last(got); got.State != "acknowledged" || e.Kind != "acknowledged" || e.Actor.Kind != "user" || e.Actor.UserID == nil || *e.Actor.UserID != member.String() || e.Actor.Label != "member@example.com" {
		t.Fatalf("after acknowledge: %+v, last entry %+v", got, e)
	}
	expect(http.StatusConflict, do(http.MethodPost, path+"/acknowledge", member, nil, nil), "acknowledge twice")
	expect(http.StatusConflict, do(http.MethodPost, path+"/reopen", member, nil, nil), "reopen an unresolved incident")

	expect(http.StatusOK, do(http.MethodPost, path+"/comments", member, map[string]any{"body": "rolling back the deploy"}, &got), "comment")
	if e := last(got); e.Kind != "commented" || e.Payload["body"] != "rolling back the deploy" || e.Actor.Kind != "user" {
		t.Fatalf("comment entry = %+v", e)
	}
	expect(http.StatusUnprocessableEntity, do(http.MethodPost, path+"/comments", member, map[string]any{"body": "  "}, nil), "blank comment")

	// Only a project member can be assigned.
	expect(http.StatusUnprocessableEntity, do(http.MethodPut, path+"/assignee", member, map[string]any{"user_id": outsider.String()}, nil), "assign a stranger")
	expect(http.StatusUnprocessableEntity, do(http.MethodPut, path+"/assignee", member, map[string]any{"user_id": uuid.NewString()}, nil), "assign an unknown user")
	if read().Assignee != nil {
		t.Fatal("a refused assignment changed the assignee")
	}
	expect(http.StatusOK, do(http.MethodPut, path+"/assignee", member, map[string]any{"user_id": viewer.String()}, &got), "assign a member")
	if got.Assignee == nil || got.Assignee.UserID != viewer.String() || last(got).Kind != "assigned" {
		t.Fatalf("after assign: %+v", got)
	}
	expect(http.StatusOK, do(http.MethodPut, path+"/assignee", member, map[string]any{"user_id": nil}, &got), "unassign")
	if got.Assignee != nil {
		t.Fatalf("after unassign: %+v", got.Assignee)
	}

	expect(http.StatusOK, do(http.MethodPut, path+"/title", member, map[string]any{"title": "Cart is broken"}, &got), "edit the title")
	if got.Title != "Cart is broken" || last(got).Kind != "title_edited" {
		t.Fatalf("after title edit: %+v", got)
	}
	expect(http.StatusUnprocessableEntity, do(http.MethodPut, path+"/title", member, map[string]any{"title": ""}, nil), "empty title")

	// An Editor sets the Severity; the Timeline names them, and the list puts
	// an open Incident ahead of a resolved one whatever its Severity.
	expect(http.StatusOK, do(http.MethodPut, path+"/severity", member, map[string]any{"severity": "low"}, &got), "set the severity")
	if e := last(got); e.Kind != "severity_changed" || e.Actor.Kind != "user" || e.Actor.Label != "member@example.com" || e.Payload["from"] != "medium" || e.Payload["to"] != "low" {
		t.Fatalf("severity entry = %+v", e)
	}
	expect(http.StatusUnprocessableEntity, do(http.MethodPut, path+"/severity", member, map[string]any{"severity": "urgent"}, nil), "unknown severity")
	var open apiIncidents
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents", member, nil, &open), "list incidents by severity")
	if refs := open.refs(); slices.Index(refs, 4) < 0 || slices.Index(refs, int(inc.Ref)) > slices.Index(refs, 4) {
		t.Fatalf("incidents by state = %v, want the open, low INC-%d before the resolved INC-4", refs, inc.Ref)
	}
	expect(http.StatusOK, do(http.MethodPut, path+"/severity", member, map[string]any{"severity": "medium"}, &got), "restore the severity")

	// Resolving by hand with the Alert still firing: it stays resolved, and the
	// Timeline says which Alerts were still firing.
	expect(http.StatusOK, do(http.MethodPost, path+"/resolve", member, nil, &got), "resolve by hand")
	firing, _ := last(got).Payload["firing_alerts"].([]any)
	if got.State != "resolved" || last(got).Kind != "resolved" || last(got).Actor.Kind != "user" || len(firing) != 1 {
		t.Fatalf("after resolve: %+v, last entry %+v", got, last(got))
	}
	expect(http.StatusConflict, do(http.MethodPost, path+"/resolve", member, nil, nil), "resolve twice")
	expect(http.StatusOK, do(http.MethodPost, path+"/reopen", member, nil, &got), "reopen")
	if got.State != "open" || last(got).Kind != "reopened" {
		t.Fatalf("after reopen: %+v", got)
	}
	// Of every respond action above (acknowledge, comment, assign, edit title,
	// set severity, resolve, reopen), exactly resolve and reopen notify, as the
	// spec lists them: a new action that changes state must appear here.
	if sent := jobs.notifications(inc.ID); !slices.Equal(sent, []alerts.NotificationKind{alerts.NotifyResolved, alerts.NotifyReopened}) {
		t.Fatalf("notifications = %v, want resolved then reopened", sent)
	}

	// Asking to resolve when the next deploy lands: shown on the Incident and in
	// the list until withdrawn, named in the Timeline, and never a notification.
	type deployRequest struct {
		ResolveOnDeploySince *time.Time     `json:"resolve_on_deploy_since"`
		Timeline             []respondEntry `json:"timeline"`
	}
	var asked deployRequest
	expect(http.StatusConflict, do(http.MethodDelete, path+"/resolve-on-deploy", member, nil, nil), "cancel without asking")
	expect(http.StatusOK, do(http.MethodPost, path+"/resolve-on-deploy", member, nil, &asked), "ask to resolve on deploy")
	if e := asked.Timeline[len(asked.Timeline)-1]; asked.ResolveOnDeploySince == nil || e.Kind != "resolve_on_deploy" || e.Actor.Kind != "user" || e.Actor.Label != "member@example.com" {
		t.Fatalf("after asking: since %v, last entry %+v", asked.ResolveOnDeploySince, asked.Timeline[len(asked.Timeline)-1])
	}
	expect(http.StatusConflict, do(http.MethodPost, path+"/resolve-on-deploy", member, nil, nil), "ask twice")
	var pending struct {
		Incidents []struct {
			Ref                  int        `json:"ref"`
			ResolveOnDeploySince *time.Time `json:"resolve_on_deploy_since"`
		} `json:"incidents"`
	}
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents", member, nil, &pending), "list a pending request")
	for _, l := range pending.Incidents {
		if (l.Ref == int(inc.Ref)) != (l.ResolveOnDeploySince != nil) {
			t.Fatalf("INC-%d lists resolve_on_deploy_since %v, want it only on INC-%d", l.Ref, l.ResolveOnDeploySince, inc.Ref)
		}
	}
	expect(http.StatusOK, do(http.MethodDelete, path+"/resolve-on-deploy", member, nil, &asked), "cancel resolve on deploy")
	if e := asked.Timeline[len(asked.Timeline)-1]; asked.ResolveOnDeploySince != nil || e.Kind != "resolve_on_deploy_cancelled" || e.Actor.Label != "member@example.com" {
		t.Fatalf("after cancelling: since %v, last entry %+v", asked.ResolveOnDeploySince, e)
	}
	got = read()

	// Muting until it gets worse: shown on the Incident and in the list, named in
	// the Timeline; while quiet the resolution is held back and recorded as such,
	// and reopening clears it and is announced.
	type quietState struct {
		Quiet    bool           `json:"quiet"`
		State    string         `json:"state"`
		Timeline []respondEntry `json:"timeline"`
	}
	var q quietState
	expect(http.StatusConflict, do(http.MethodDelete, path+"/quiet", member, nil, nil), "unmute without muting")
	expect(http.StatusOK, do(http.MethodPost, path+"/quiet", member, nil, &q), "mute until it gets worse")
	if e := q.Timeline[len(q.Timeline)-1]; !q.Quiet || e.Kind != "quieted" || e.Actor.Kind != "user" || e.Actor.Label != "member@example.com" {
		t.Fatalf("after muting: quiet %v, last entry %+v", q.Quiet, q.Timeline[len(q.Timeline)-1])
	}
	expect(http.StatusConflict, do(http.MethodPost, path+"/quiet", member, nil, nil), "mute twice")
	var quietList struct {
		Incidents []struct {
			Ref   int  `json:"ref"`
			Quiet bool `json:"quiet"`
		} `json:"incidents"`
	}
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents", member, nil, &quietList), "list a quiet incident")
	for _, l := range quietList.Incidents {
		if l.Quiet != (l.Ref == int(inc.Ref)) {
			t.Fatalf("INC-%d lists quiet %v, want it only on INC-%d", l.Ref, l.Quiet, inc.Ref)
		}
	}
	expect(http.StatusOK, do(http.MethodDelete, path+"/quiet", member, nil, &q), "unmute")
	if e := q.Timeline[len(q.Timeline)-1]; q.Quiet || e.Kind != "quiet_ended" || e.Actor.Label != "member@example.com" {
		t.Fatalf("after unmuting: quiet %v, last entry %+v", q.Quiet, e)
	}

	expect(http.StatusOK, do(http.MethodPost, path+"/quiet", member, nil, &q), "mute again")
	expect(http.StatusOK, do(http.MethodPost, path+"/resolve", member, nil, &q), "resolve while quiet")
	expect(http.StatusConflict, do(http.MethodPost, path+"/quiet", member, nil, nil), "mute a resolved incident")
	if held := q.Timeline[len(q.Timeline)-1]; !q.Quiet || q.State != "resolved" || held.Kind != "not_notified" || held.Payload["reason"] != "quiet" || held.Payload["notification"] != "resolved" {
		t.Fatalf("resolved while quiet: quiet %v, state %s, last entry %+v, want the resolution held back for the reason quiet", q.Quiet, q.State, held)
	}
	expect(http.StatusOK, do(http.MethodPost, path+"/reopen", member, nil, &q), "reopen")
	if q.Quiet || q.State != "open" {
		t.Fatalf("after reopening: quiet %v, state %s, want open and not quiet", q.Quiet, q.State)
	}
	if sent := jobs.notifications(inc.ID); !slices.Equal(sent, []alerts.NotificationKind{alerts.NotifyResolved, alerts.NotifyReopened, alerts.NotifyReopened}) {
		t.Fatalf("notifications = %v, want the quiet resolution held back and the reopening announced", sent)
	}
	got = read()

	// The Timeline is append-only: no operation edits or deletes an entry.
	entry := got.Timeline[0].ID
	for _, method := range []string{http.MethodPut, http.MethodPatch, http.MethodDelete} {
		for _, user := range []uuid.UUID{member, viewer} {
			status := do(method, path+"/timeline/"+strconv.FormatInt(entry, 10), user, map[string]any{"body": "x"}, nil)
			if status != http.StatusNotFound && status != http.StatusMethodNotAllowed {
				t.Fatalf("%s a Timeline entry: status %d", method, status)
			}
		}
	}
	if after := read(); len(after.Timeline) != len(got.Timeline) || after.Timeline[0].ID != entry {
		t.Fatalf("the Timeline changed: %d entries, want %d", len(after.Timeline), len(got.Timeline))
	}

	// An Editor chooses the Cause among the Issues of the Incident's app; the
	// Cause it replaces becomes a Related issue and the Timeline names who chose.
	issueIDs := map[string]string{}
	for _, is := range []struct{ fingerprint, title string }{{"aaaaaaaaaaaaaaaa", "412 Insufficient disk space"}, {"bbbbbbbbbbbbbbbb", "429 Slow down"}} {
		var id string
		if err := pool.QueryRow(ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, status_code, title, first_seen, last_seen)
			VALUES ($1, $2, $3, 1, 'response', 412, $4, now(), now()) RETURNING id`, seed.ProjectID, seed.AppID, is.fingerprint, is.title).Scan(&id); err != nil {
			t.Fatal(err)
		}
		issueIDs[is.fingerprint] = id
	}
	if _, err := pool.Exec(ctx, `UPDATE incidents SET cause_fingerprint = 'aaaaaaaaaaaaaaaa', cause_share = 0.7 WHERE id = $1`, inc.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO incident_related_issues (incident_id, fingerprint, share) VALUES ($1, 'bbbbbbbbbbbbbbbb', 0.3)`, inc.ID); err != nil {
		t.Fatal(err)
	}
	type issueRef struct {
		ID    string   `json:"id"`
		Title string   `json:"title"`
		Share *float64 `json:"share"`
	}
	type causeIncident struct {
		Cause *struct {
			issueRef
			Edited bool `json:"edited"`
		} `json:"cause"`
		RelatedIssues []issueRef     `json:"related_issues"`
		Timeline      []respondEntry `json:"timeline"`
	}
	var withCause causeIncident
	expect(http.StatusOK, do(http.MethodGet, path, member, nil, &withCause), "read the cause")
	if c := withCause.Cause; c == nil || c.ID != issueIDs["aaaaaaaaaaaaaaaa"] || c.Edited || c.Share == nil || *c.Share != 0.7 ||
		len(withCause.RelatedIssues) != 1 || withCause.RelatedIssues[0].ID != issueIDs["bbbbbbbbbbbbbbbb"] {
		t.Fatalf("cause = %+v, related = %+v", withCause.Cause, withCause.RelatedIssues)
	}
	setCause := map[string]any{"issue_id": issueIDs["bbbbbbbbbbbbbbbb"]}
	expect(http.StatusForbidden, do(http.MethodPut, path+"/cause", viewer, setCause, nil), "viewer: set cause")
	expect(http.StatusUnauthorized, do(http.MethodPut, path+"/cause", uuid.Nil, setCause, nil), "read key: set cause")
	expect(http.StatusNotFound, do(http.MethodPut, path+"/cause", outsider, setCause, nil), "outsider: set cause")
	expect(http.StatusUnprocessableEntity, do(http.MethodPut, path+"/cause", member, map[string]any{"issue_id": uuid.NewString()}, nil), "set cause to an unknown issue")
	// A performance Issue explains no failure: it cannot be the Cause.
	var perfIssue string
	if err := pool.QueryRow(ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, detector, title, first_seen, last_seen)
		VALUES ($1, $2, 'cccccccccccccccc', 1, 'performance', 'slow_query', 'Slow query: SELECT ?', now(), now()) RETURNING id`, seed.ProjectID, seed.AppID).Scan(&perfIssue); err != nil {
		t.Fatal(err)
	}
	expect(http.StatusUnprocessableEntity, do(http.MethodPut, path+"/cause", member, map[string]any{"issue_id": perfIssue}, nil), "set cause to a performance issue")
	expect(http.StatusOK, do(http.MethodPut, path+"/cause", member, setCause, &withCause), "set the cause")
	if c := withCause.Cause; c == nil || c.ID != issueIDs["bbbbbbbbbbbbbbbb"] || !c.Edited || c.Share != nil ||
		len(withCause.RelatedIssues) != 1 || withCause.RelatedIssues[0].ID != issueIDs["aaaaaaaaaaaaaaaa"] {
		t.Fatalf("after set cause: cause = %+v, related = %+v", withCause.Cause, withCause.RelatedIssues)
	}
	if e := withCause.Timeline[len(withCause.Timeline)-1]; e.Kind != "cause_changed" || e.Actor.Kind != "user" || e.Actor.Label != "member@example.com" || e.Payload["fingerprint"] != "bbbbbbbbbbbbbbbb" {
		t.Fatalf("cause entry = %+v", e)
	}

	// The list carries the cached failure facts and the Cause's title, without
	// a query per row; an Incident without either has them null.
	type listFacts struct {
		Ref    int `json:"ref"`
		Impact *struct {
			Failures     *int64  `json:"failures"`
			FailureTrend []int64 `json:"failure_trend"`
		} `json:"impact"`
		Cause *struct {
			Title string   `json:"title"`
			Share *float64 `json:"share"`
		} `json:"cause"`
	}
	if _, err := pool.Exec(ctx, `UPDATE incidents SET affected_consumers = 3, anonymous_share = 0, endpoint_count = 1, peak_failing_share = 0.4,
		failures = 42, failure_trend = '{1,2,39}' WHERE id = $1`, inc.ID); err != nil {
		t.Fatal(err)
	}
	var facts struct {
		Incidents []listFacts `json:"incidents"`
	}
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents", member, nil, &facts), "list incident facts")
	for _, l := range facts.Incidents {
		switch l.Ref {
		case int(inc.Ref):
			if l.Impact == nil || l.Impact.Failures == nil || *l.Impact.Failures != 42 || !slices.Equal(l.Impact.FailureTrend, []int64{1, 2, 39}) {
				t.Errorf("INC-%d impact = %+v, want 42 failures and trend 1, 2, 39", l.Ref, l.Impact)
			}
			if l.Cause == nil || l.Cause.Title != "429 Slow down" || l.Cause.Share != nil {
				t.Errorf("INC-%d cause = %+v, want the chosen Issue without a share", l.Ref, l.Cause)
			}
		case 4:
			if l.Impact != nil || l.Cause != nil {
				t.Errorf("INC-4 impact = %+v, cause = %+v, want neither", l.Impact, l.Cause)
			}
		}
	}

	// The assignee picker lists the project's members for people who can respond.
	var members struct {
		Members []struct {
			UserID string `json:"user_id"`
			Name   string `json:"name"`
		} `json:"members"`
	}
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents/assignees", member, nil, &members), "list assignees")
	ids := []string{}
	for _, m := range members.Members {
		ids = append(ids, m.UserID)
	}
	if !slices.Contains(ids, viewer.String()) || !slices.Contains(ids, member.String()) || slices.Contains(ids, outsider.String()) {
		t.Fatalf("assignees = %v", ids)
	}
	expect(http.StatusForbidden, do(http.MethodGet, base+"/incidents/assignees", viewer, nil, nil), "viewer lists assignees")
}

// testHealthUptimeIncidentsAPI opens an Incident from a health check's Alert
// and one from an uptime monitor's, as the alerts engine does, and reads them
// through the list and detail: each Alert names its source kind and the id of
// the check, or of the app for an uptime monitor.
func testHealthUptimeIncidentsAPI(t *testing.T, ctx context.Context,
	do func(method, path string, user uuid.UUID, body, out any) int, expect func(want, got int, what string),
	pool *pgxpool.Pool, base string, seed bootstrap.Result, member uuid.UUID) {
	t.Helper()
	q := db.New(pool)
	now := time.Now().UTC()
	check, err := q.CreateHealthCheck(ctx, db.CreateHealthCheckParams{
		ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
		Url: "https://shop.example.com/healthz", ExpectedStatus: 200, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	checkAlert, uptimeAlert := uuid.New(), uuid.New()
	if _, err := q.OpenHealthCheckEvent(ctx, db.OpenHealthCheckEventParams{ID: checkAlert, HealthCheckID: check.ID, Value: 12, StartedAt: now, Details: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	if _, err := q.OpenUptimeEvent(ctx, db.OpenUptimeEventParams{ID: uptimeAlert, AppID: seed.AppID, Environment: "production", Value: 240, StartedAt: now}); err != nil {
		t.Fatal(err)
	}
	opened := map[string]db.Incident{}
	for _, a := range []incidents.Alert{
		{ID: checkAlert, Source: incidents.Source{Kind: incidents.SourceHealthCheck, ID: check.ID, Name: incidents.HealthCheckSourceName(check.Url)}},
		{ID: uptimeAlert, Source: incidents.Source{Kind: incidents.SourceUptime, ID: seed.AppID, Name: incidents.UptimeSourceName}},
	} {
		a.ProjectID, a.AppID, a.AppName, a.Environment, a.StartedAt = seed.ProjectID, seed.AppID, "Storefront", "production", now
		inc, err := incidents.Open(ctx, q, a)
		if err != nil {
			t.Fatal(err)
		}
		opened[string(a.Source.Kind)] = inc
	}

	var l apiIncidents
	expect(http.StatusOK, do(http.MethodGet, base+"/incidents?state=open", member, nil, &l), "list open incidents")
	seen := map[string]bool{}
	for _, i := range l.Incidents {
		seen[i.Title] = true
	}
	for _, title := range []string{"shop.example.com/healthz on Storefront · production", "No heartbeats on Storefront · production"} {
		if !seen[title] {
			t.Errorf("the Incidents list lacks %q: %v", title, seen)
		}
	}

	for kind, want := range map[string]string{"health_check": check.ID.String(), "uptime": seed.AppID.String()} {
		var got apiIncident
		expect(http.StatusOK, do(http.MethodGet, base+"/incidents/"+strconv.Itoa(int(opened[kind].Ref)), member, nil, &got), "read the "+kind+" incident")
		if len(got.Alerts) != 1 || got.Alerts[0].Source.Kind != kind || got.Alerts[0].Source.ID == nil || *got.Alerts[0].Source.ID != want ||
			got.Alerts[0].Scope.AppID == nil || *got.Alerts[0].Scope.AppID != seed.AppID.String() || got.Alerts[0].State != "triggered" {
			t.Errorf("%s incident alerts = %+v, want source id %s", kind, got.Alerts, want)
		}
	}
}

// fakeIngestHealth reports the projects in degraded, or err.
type fakeIngestHealth struct {
	mu       sync.Mutex
	degraded map[uuid.UUID]bool
	err      error
}

func (f *fakeIngestHealth) Degraded(_ context.Context, project uuid.UUID, _ time.Time) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.degraded[project], f.err
}

func (f *fakeIngestHealth) set(project uuid.UUID, degraded bool, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.degraded, f.err = map[uuid.UUID]bool{project: degraded}, err
}

// testIngestDegradedNotice reads the "APILens ingest degraded" flag of the
// Incidents list: set while the project's ingest is in trouble, clear once it
// recovers, and clear when the signal cannot be read.
func testIngestDegradedNotice(t *testing.T,
	do func(method, path string, user uuid.UUID, body, out any) int, expect func(want, got int, what string),
	health *fakeIngestHealth, base string, seed bootstrap.Result, member uuid.UUID) {
	t.Helper()
	for _, tc := range []struct {
		name     string
		degraded bool
		err      error
		want     bool
	}{
		{"healthy ingest", false, nil, false},
		{"degraded ingest", true, nil, true},
		{"recovered ingest", false, nil, false},
		{"unreadable signal", true, errors.New("valkey down"), false},
	} {
		health.set(seed.ProjectID, tc.degraded, tc.err)
		var l apiIncidents
		expect(http.StatusOK, do(http.MethodGet, base+"/incidents", member, nil, &l), "list incidents: "+tc.name)
		if l.IngestDegraded != tc.want {
			t.Errorf("%s: ingest_degraded = %v, want %v", tc.name, l.IngestDegraded, tc.want)
		}
	}
}
