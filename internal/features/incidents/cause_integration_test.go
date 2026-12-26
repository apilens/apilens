//go:build integration

package incidents_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

const (
	diskFull  = "aaaaaaaaaaaaaaaa"
	rateLimit = "bbbbbbbbbbbbbbbb"
)

func (f *impactFixture) issue(t *testing.T, fingerprint, title string, status int) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, status_code, title, first_seen, last_seen)
		VALUES ($1, $2, $3, 1, 'response', $4, $5, $6, $6)`, f.seed.ProjectID, f.seed.AppID, fingerprint, status, title, f.started); err != nil {
		t.Fatal(err)
	}
}

// failures inserts n failing requests of one Fingerprint, spread over the
// given paths, in the environment.
func (f *impactFixture) failures(t *testing.T, env, fingerprint string, status uint16, n int, paths ...string) {
	t.Helper()
	rows := make([]pipeline.RequestRow, 0, n)
	for i := range n {
		r := f.request(f.started.Add(time.Duration(1+i%20)*time.Minute), "POST", paths[i%len(paths)], status, 20, "c")
		r.Environment, r.Fingerprint, r.FingerprintVersion = env, fingerprint, 1
		rows = append(rows, r)
	}
	f.insert(t, rows...)
}

// place puts an Alert in an Incident the way an Issue Detector does: with the
// Fingerprint of its Issue, on one endpoint.
func (f *impactFixture) place(t *testing.T, env, fingerprint, endpoint string, at time.Time) (db.Incident, incidents.Placement) {
	t.Helper()
	var inc db.Incident
	var placed incidents.Placement
	err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
		var err error
		inc, placed, err = incidents.Place(f.ctx, db.New(tx), incidents.Alert{
			ID: insertAlert(t, f.ctx, tx), Source: incidents.Source{Kind: incidents.SourceDetector, Key: "issue_escalation", Name: "Issue escalation"},
			ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, AppName: "Storefront", Environment: env, Endpoint: endpoint,
			Fingerprint: fingerprint, IssueTitle: "412 Insufficient disk space", StartedAt: at,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return inc, placed
}

func (f *impactFixture) incident(t *testing.T, id uuid.UUID) db.Incident {
	t.Helper()
	inc, err := db.New(f.pool).GetIncidentByRef(f.ctx, db.GetIncidentByRefParams{ProjectID: f.seed.ProjectID, Ref: f.refOf(t, id)})
	if err != nil {
		t.Fatal(err)
	}
	return inc
}

func (f *impactFixture) refOf(t *testing.T, id uuid.UUID) int32 {
	t.Helper()
	var ref int32
	if err := f.pool.QueryRow(f.ctx, `SELECT ref FROM incidents WHERE id = $1`, id).Scan(&ref); err != nil {
		t.Fatal(err)
	}
	return ref
}

func (f *impactFixture) related(t *testing.T, id uuid.UUID) []string {
	t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT fingerprint FROM incident_related_issues WHERE incident_id = $1 ORDER BY share DESC, fingerprint`, id)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var fp string
		if err := rows.Scan(&fp); err != nil {
			t.Fatal(err)
		}
		out = append(out, fp)
	}
	return out
}

func (f *impactFixture) refresher(now *time.Time, t *testing.T) *incidents.Refresher {
	return incidents.NewRefresher(f.pool, incidents.NewReader(f.conn), testutil.Logger(t), incidents.RefreshOptions{Now: func() time.Time { return *now }})
}

func causeOf(inc db.Incident) string {
	if inc.CauseFingerprint == nil {
		return ""
	}
	return *inc.CauseFingerprint
}

// TestCauseAcrossEndpoints: one 412 message failing on four endpoints, with
// Alerts staggered over 30 minutes, is one Incident whose Cause is that Issue
// and whose title names four endpoints.
func TestCauseAcrossEndpoints(t *testing.T) {
	f := newImpactFixture(t)
	f.issue(t, diskFull, "412 Insufficient disk space", 412)
	paths := []string{"/upload", "/export", "/backup", "/import"}
	f.failures(t, "production", diskFull, 412, 40, paths...)

	var first db.Incident
	for i, p := range paths {
		inc, placed := f.place(t, "production", diskFull, p, f.started.Add(time.Duration(i*10+i)*time.Minute))
		if i == 0 {
			first = inc
		} else if inc.ID != first.ID || placed != incidents.Joined {
			t.Fatalf("alert %d on %s: incident %s (%v), want to join %s", i, p, inc.ID, placed, first.ID)
		}
	}

	now := f.now
	if err := f.refresher(&now, t).Run(f.ctx); err != nil {
		t.Fatal(err)
	}
	got := f.incident(t, first.ID)
	if causeOf(got) != diskFull || got.CauseShare == nil || *got.CauseShare != 1 {
		t.Fatalf("cause = %q share %v, want %q at 100%%", causeOf(got), got.CauseShare, diskFull)
	}
	if want := "412 Insufficient disk space on Storefront · 4 endpoints"; got.Title != want {
		t.Errorf("title = %q, want %q", got.Title, want)
	}
}

// TestCauseSplit: Issues at 70% and 30% of the failures give one Cause and
// one Related issue; at 95% and 5% there is no Related issue.
func TestCauseSplit(t *testing.T) {
	f := newImpactFixture(t)
	f.issue(t, diskFull, "412 Insufficient disk space", 412)
	f.issue(t, rateLimit, "429 Slow down", 429)
	now := f.now
	r := f.refresher(&now, t)

	f.failures(t, "staging", diskFull, 412, 70, "/upload")
	f.failures(t, "staging", rateLimit, 429, 30, "/upload")
	f.failures(t, "qa", diskFull, 412, 95, "/upload")
	f.failures(t, "qa", rateLimit, 429, 5, "/upload")
	seventy, _ := f.place(t, "staging", diskFull, "/upload", f.started)
	ninetyFive, _ := f.place(t, "qa", diskFull, "/upload", f.started)
	if err := r.Run(f.ctx); err != nil {
		t.Fatal(err)
	}

	if got := f.incident(t, seventy.ID); causeOf(got) != diskFull {
		t.Errorf("70/30 cause = %q, want %q", causeOf(got), diskFull)
	}
	if got := f.related(t, seventy.ID); len(got) != 1 || got[0] != rateLimit {
		t.Errorf("70/30 related = %v, want [%s]", got, rateLimit)
	}
	if got := f.incident(t, ninetyFive.ID); causeOf(got) != diskFull {
		t.Errorf("95/5 cause = %q, want %q", causeOf(got), diskFull)
	}
	if got := f.related(t, ninetyFive.ID); len(got) != 0 {
		t.Errorf("95/5 related = %v, want none", got)
	}
}

// TestCauseChosenByPerson: a Cause a person chose survives later refreshes and
// is on the Timeline; the Cause it replaced becomes a Related issue.
func TestCauseChosenByPerson(t *testing.T) {
	f := newImpactFixture(t)
	f.issue(t, diskFull, "412 Insufficient disk space", 412)
	f.issue(t, rateLimit, "429 Slow down", 429)
	f.failures(t, "production", diskFull, 412, 70, "/upload")
	f.failures(t, "production", rateLimit, 429, 30, "/upload")
	inc, _ := f.place(t, "production", diskFull, "/upload", f.started)
	now := f.now
	r := f.refresher(&now, t)
	if err := r.Run(f.ctx); err != nil {
		t.Fatal(err)
	}

	ada := incidents.Actor{UserID: uuid.New(), Label: "Ada"}
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada.UserID); err != nil {
		t.Fatal(err)
	}
	err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
		_, err := incidents.ChooseCause(f.ctx, db.New(tx), f.incident(t, inc.ID), ada, incidents.ChosenCause{Fingerprint: rateLimit, Title: "429 Slow down"})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}

	now = now.Add(2 * incidents.CauseEvery)
	if err := r.Run(f.ctx); err != nil {
		t.Fatal(err)
	}
	got := f.incident(t, inc.ID)
	if causeOf(got) != rateLimit || !got.CauseEdited {
		t.Fatalf("cause = %q edited=%v after refresh, want the chosen %q", causeOf(got), got.CauseEdited, rateLimit)
	}
	if rel := f.related(t, inc.ID); len(rel) != 1 || rel[0] != diskFull {
		t.Errorf("related = %v, want the replaced cause [%s]", rel, diskFull)
	}
	var entries []db.IncidentTimeline
	rows, err := db.New(f.pool).ListIncidentTimeline(f.ctx, inc.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range rows {
		if e.Kind == string(incidents.TimelineCauseChanged) {
			entries = append(entries, e)
		}
	}
	if len(entries) != 1 || entries[0].ActorLabel != "Ada" || entries[0].ActorKind != "user" {
		t.Fatalf("cause_changed entries = %+v, want one by Ada", entries)
	}
}

// TestGroupAndRecurByCause: an Alert whose Fingerprint is an Incident's Cause
// or Related issue joins it on another endpoint and long after the window; a
// resolved Incident is a Recurrence of by Cause even on other endpoints.
func TestGroupAndRecurByCause(t *testing.T) {
	f := newImpactFixture(t)
	f.issue(t, diskFull, "412 Insufficient disk space", 412)
	f.issue(t, rateLimit, "429 Slow down", 429)
	f.failures(t, "production", diskFull, 412, 70, "/upload")
	f.failures(t, "production", rateLimit, 429, 30, "/upload")

	// A rule's Alert opens the Incident; it has no Fingerprint of its own.
	var inc db.Incident
	err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
		var err error
		inc, _, err = incidents.Place(f.ctx, db.New(tx), incidents.Alert{
			ID: insertAlert(t, f.ctx, tx), Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout 5xx"},
			ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, AppName: "Storefront", Environment: "production", StartedAt: f.started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	now := f.now
	if err := f.refresher(&now, t).Run(f.ctx); err != nil {
		t.Fatal(err)
	}

	for _, fp := range []string{diskFull, rateLimit} {
		joined, placed := f.place(t, "production", fp, "/other-"+fp[:1], f.started.Add(90*time.Minute))
		if joined.ID != inc.ID || placed != incidents.Joined {
			t.Fatalf("Alert with Fingerprint %s: incident %s (%v), want to join %s", fp, joined.ID, placed, inc.ID)
		}
	}

	if _, err := db.New(f.pool).ResolveIncident(f.ctx, db.ResolveIncidentParams{ID: inc.ID, ResolvedAt: f.started.Add(100 * time.Minute)}); err != nil {
		t.Fatal(err)
	}
	next, placed := f.place(t, "production", diskFull, "/different", f.started.Add(5*time.Hour))
	if placed != incidents.Opened || next.RecurrenceOf == nil || *next.RecurrenceOf != inc.ID {
		t.Fatalf("placed %v, recurrence_of %v; want a new Incident that recurs %s", placed, next.RecurrenceOf, inc.ID)
	}
	if got := next.CauseKey; got != "fp:"+diskFull {
		t.Errorf("cause key = %q", got)
	}
}
