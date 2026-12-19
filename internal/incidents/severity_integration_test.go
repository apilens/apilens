//go:build integration

package incidents_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

type severityRun struct {
	f        *impactFixture
	inc      db.Incident
	now      time.Time
	raised   []time.Time
	refresh  *incidents.Refresher
	minute   int
	envation string
}

// newSeverityRun opens an Incident of a rule on the fixture's app in env and
// drives the Impact refresher with a clock the test moves.
func newSeverityRun(t *testing.T, env, metric string, threshold float64) *severityRun {
	t.Helper()
	f := newImpactFixture(t)
	if env == "production" {
		if _, err := f.pool.Exec(f.ctx, `UPDATE environments SET is_production = true WHERE project_id = $1 AND name = 'production'`, f.seed.ProjectID); err != nil {
			t.Fatal(err)
		}
	} else {
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO environments (id, project_id, name, is_production) VALUES ($1, $2, $3, false)`, uuid.New(), f.seed.ProjectID, env); err != nil {
			t.Fatal(err)
		}
	}
	inc := f.openIncident(t, metric, threshold)
	if _, err := f.pool.Exec(f.ctx, `UPDATE incidents SET environment = $2 WHERE id = $1`, inc.ID, env); err != nil {
		t.Fatal(err)
	}
	r := &severityRun{f: f, inc: inc, now: f.now, envation: env}
	r.refresh = incidents.NewRefresher(f.pool, incidents.NewReader(f.conn), testutil.Logger(t), incidents.RefreshOptions{
		Now: func() time.Time { return r.now },
		OnSeverityRaised: func(_ context.Context, _ pgx.Tx, _ uuid.UUID, at time.Time) error {
			r.raised = append(r.raised, at)
			return nil
		},
	})
	return r
}

// minuteOf inserts one minute of 100 requests, failing of them with a 500.
func (r *severityRun) minuteOf(t *testing.T, failing int) {
	t.Helper()
	r.minute++
	at := r.f.started.Add(time.Duration(r.minute) * time.Minute)
	rows := make([]pipeline.RequestRow, 100)
	for i := range rows {
		status := uint16(200)
		if i < failing {
			status = 500
		}
		rows[i] = r.f.request(at, "POST", "/pay", status, 20, "c1")
		rows[i].Environment = r.envation
	}
	r.f.insert(t, rows...)
}

// evaluate moves the clock by after and runs the refresher.
func (r *severityRun) evaluate(t *testing.T, after time.Duration) string {
	t.Helper()
	r.now = r.now.Add(after)
	if err := r.refresh.Run(r.f.ctx); err != nil {
		t.Fatal(err)
	}
	var sev string
	if err := r.f.pool.QueryRow(r.f.ctx, `SELECT severity FROM incidents WHERE id = $1`, r.inc.ID).Scan(&sev); err != nil {
		t.Fatal(err)
	}
	return sev
}

func (r *severityRun) changes(t *testing.T) []string {
	t.Helper()
	rows, err := db.New(r.f.pool).ListIncidentTimeline(r.f.ctx, r.inc.ID)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, row := range rows {
		if row.Kind != string(incidents.TimelineSeverityChanged) {
			continue
		}
		var p struct{ From, To, By string }
		if err := json.Unmarshal(row.Payload, &p); err != nil {
			t.Fatal(err)
		}
		out = append(out, p.From+">"+p.To+" by "+p.By)
	}
	return out
}

// TestSeverityRisesWithImpact: a production Incident growing from 10% to 60%
// failing goes Medium, High, Critical; each rise is on the Timeline; and
// failures falling away lowers nothing.
func TestSeverityRisesWithImpact(t *testing.T) {
	r := newSeverityRun(t, "production", "server_errors", 1)
	r.minuteOf(t, 10)
	if got := r.evaluate(t, 0); got != "medium" {
		t.Fatalf("at 10%% failing: %s, want medium", got)
	}
	r.minuteOf(t, 30)
	if got := r.evaluate(t, 5*time.Minute); got != "high" {
		t.Fatalf("at 30%% failing: %s, want high", got)
	}
	r.minuteOf(t, 60)
	if got := r.evaluate(t, 5*time.Minute); got != "critical" {
		t.Fatalf("at 60%% failing: %s, want critical", got)
	}
	for i := 0; i < 3; i++ {
		r.minuteOf(t, 0)
	}
	if got := r.evaluate(t, 5*time.Minute); got != "critical" {
		t.Fatalf("after failures fell: %s, want critical", got)
	}
	want := []string{"medium>high by system", "high>critical by system"}
	if got := r.changes(t); len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("Timeline severity changes = %v, want %v", got, want)
	}
}

// TestSeverityRiseNotifications: a rise notifies, but a second rise within 15
// minutes of the last notification does not, and one after 15 minutes does.
func TestSeverityRiseNotifications(t *testing.T) {
	r := newSeverityRun(t, "production", "server_errors", 1)
	r.minuteOf(t, 30)
	r.evaluate(t, 0) // medium to high
	if len(r.raised) != 1 {
		t.Fatalf("notifications after the first rise = %d, want 1", len(r.raised))
	}
	r.minuteOf(t, 60)
	if got := r.evaluate(t, 5*time.Minute); got != "critical" || len(r.raised) != 1 {
		t.Fatalf("critical after 5 minutes: severity %s with %d notifications, want critical with 1", got, len(r.raised))
	}

	// A later Incident rises twice, 16 minutes apart.
	r = newSeverityRun(t, "production", "server_errors", 1)
	r.minuteOf(t, 30)
	r.evaluate(t, 0)
	r.minuteOf(t, 60)
	r.evaluate(t, 16*time.Minute)
	if len(r.raised) != 2 || r.raised[1].Sub(r.raised[0]) < 15*time.Minute {
		t.Fatalf("notifications = %v, want two at least 15 minutes apart", r.raised)
	}
}

// TestSeverityRisesWhileAcknowledged: acknowledging an Incident does not
// freeze Severity; it keeps rising and announcing until the Incident resolves.
func TestSeverityRisesWhileAcknowledged(t *testing.T) {
	r := newSeverityRun(t, "production", "server_errors", 1)
	r.minuteOf(t, 10)
	r.evaluate(t, 0)
	ada := incidents.Actor{UserID: uuid.New(), Label: "Ada"}
	if _, err := r.f.pool.Exec(r.f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada.UserID); err != nil {
		t.Fatal(err)
	}
	q := db.New(r.f.pool)
	if _, err := incidents.Acknowledge(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	r.minuteOf(t, 60)
	if got := r.evaluate(t, 5*time.Minute); got != "critical" {
		t.Fatalf("acknowledged at 60%% failing: %s, want critical", got)
	}
	if len(r.raised) != 1 {
		t.Fatalf("notifications = %d, want 1", len(r.raised))
	}
	if _, err := q.ResolveIncident(r.f.ctx, db.ResolveIncidentParams{ID: r.inc.ID, ResolvedAt: r.now}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.f.pool.Exec(r.f.ctx, `UPDATE incidents SET severity = 'medium' WHERE id = $1`, r.inc.ID); err != nil {
		t.Fatal(err)
	}
	res, err := incidents.EvaluateSeverity(r.f.ctx, q, r.inc.ID, incidents.SeverityInput{Production: true, FailingShare: 0.6}, r.now)
	if err != nil || res.Changed {
		t.Fatalf("EvaluateSeverity on a resolved Incident = %+v, %v, want no change", res, err)
	}
}

// TestSeverityCappedOutsideProduction: the same growth in staging stops at Medium.
func TestSeverityCappedOutsideProduction(t *testing.T) {
	r := newSeverityRun(t, "staging", "server_errors", 1)
	r.minuteOf(t, 10)
	r.evaluate(t, 0)
	r.minuteOf(t, 60)
	if got := r.evaluate(t, 5*time.Minute); got != "medium" {
		t.Fatalf("staging at 60%% failing: %s, want medium", got)
	}
	if len(r.raised) != 0 {
		t.Fatalf("notifications = %d, want none", len(r.raised))
	}
}

// TestSeverityLatencyOnlyIsLow: an Incident of a latency rule is Low even
// though it opened as Medium.
func TestSeverityLatencyOnlyIsLow(t *testing.T) {
	r := newSeverityRun(t, "production", "p95", 100)
	r.minute++
	row := r.f.request(r.f.started.Add(time.Minute), "GET", "/slow", 200, 900, "c1")
	r.f.insert(t, row)
	if got := r.evaluate(t, 0); got != "low" {
		t.Fatalf("latency-only: %s, want low", got)
	}
	if got := r.changes(t); len(got) != 1 || got[0] != "medium>low by system" {
		t.Fatalf("Timeline severity changes = %v", got)
	}
}

// TestSeverityLatencyDetectorIsLow: an Incident of the Latency regression
// Detector is Low like one of a latency rule, since nothing fails.
func TestSeverityLatencyDetectorIsLow(t *testing.T) {
	r := newSeverityRun(t, "production", "", 0)
	if _, err := r.f.pool.Exec(r.f.ctx, `UPDATE alert_events SET kind = 'detector', detector = 'latency_regression', project_id = $2, app_id = $3, environment = 'production' WHERE incident_id = $1`,
		r.inc.ID, r.f.seed.ProjectID, r.f.seed.AppID); err != nil {
		t.Fatal(err)
	}
	r.f.insert(t, r.f.request(r.f.started.Add(time.Minute), "GET", "/slow", 200, 900, "c1"))
	if got := r.evaluate(t, 0); got != "low" {
		t.Fatalf("latency regression Detector Incident: %s, want low", got)
	}
}

// TestSeverityByAPerson: after a person sets Severity it no longer changes on
// its own, the Timeline names the person, and a person may set High in
// staging.
func TestSeverityByAPerson(t *testing.T) {
	r := newSeverityRun(t, "production", "server_errors", 1)
	r.minuteOf(t, 10)
	r.evaluate(t, 0)
	ada := incidents.Actor{UserID: uuid.New(), Label: "Ada"}
	if _, err := r.f.pool.Exec(r.f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada.UserID); err != nil {
		t.Fatal(err)
	}
	q := db.New(r.f.pool)
	if err := incidents.SetSeverity(r.f.ctx, q, r.inc.ID, ada, "low"); err != nil {
		t.Fatal(err)
	}
	r.minuteOf(t, 60)
	if got := r.evaluate(t, 5*time.Minute); got != "low" {
		t.Fatalf("after a person set low: %s, want it to stay low", got)
	}
	rows, err := q.ListIncidentTimeline(r.f.ctx, r.inc.ID)
	if err != nil {
		t.Fatal(err)
	}
	last := rows[len(rows)-1]
	if last.Kind != "severity_changed" || last.ActorLabel != "Ada" || last.ActorKind != "user" {
		t.Fatalf("last Timeline entry = %+v, want Ada's severity_changed", last)
	}
	if err := incidents.SetSeverity(r.f.ctx, q, r.inc.ID, ada, "urgent"); err != incidents.ErrSeverity {
		t.Fatalf("unknown severity: %v, want ErrSeverity", err)
	}

	staging := newSeverityRun(t, "staging", "server_errors", 1)
	if _, err := staging.f.pool.Exec(staging.f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada.UserID); err != nil {
		t.Fatal(err)
	}
	if err := incidents.SetSeverity(staging.f.ctx, db.New(staging.f.pool), staging.inc.ID, ada, "high"); err != nil {
		t.Fatal(err)
	}
	staging.minuteOf(t, 60)
	if got := staging.evaluate(t, 5*time.Minute); got != "high" {
		t.Fatalf("staging after a person set high: %s, want high", got)
	}
	if got := staging.changes(t); len(got) != 1 || got[0] != "medium>high by user" {
		t.Fatalf("Timeline severity changes = %v", got)
	}
}

// TestQuietEndsOnSeverityRise: a quiet Incident stays quiet while its Severity
// holds, a rise ends the quiet (the Timeline says to which Severity) and is
// announced as usual, and reopening by hand an Incident that resolved quiet
// clears it.
func TestQuietEndsOnSeverityRise(t *testing.T) {
	r := newSeverityRun(t, "production", "server_errors", 1)
	ada := incidents.Actor{UserID: uuid.New(), Label: "Ada"}
	if _, err := r.f.pool.Exec(r.f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'ada@example.com')`, ada.UserID); err != nil {
		t.Fatal(err)
	}
	q := db.New(r.f.pool)
	quiet := func() bool {
		t.Helper()
		var quiet bool
		if err := r.f.pool.QueryRow(r.f.ctx, `SELECT quiet FROM incidents WHERE id = $1`, r.inc.ID).Scan(&quiet); err != nil {
			t.Fatal(err)
		}
		return quiet
	}
	kinds := func() []string {
		t.Helper()
		rows, err := q.ListIncidentTimeline(r.f.ctx, r.inc.ID)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, row := range rows {
			out = append(out, row.Kind)
		}
		return out
	}

	r.minuteOf(t, 10)
	if got := r.evaluate(t, 0); got != "medium" {
		t.Fatalf("at 10%% failing: %s, want medium", got)
	}
	if _, err := incidents.Quiet(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	if _, err := incidents.Quiet(r.f.ctx, q, r.inc.ID, ada); err == nil {
		t.Fatal("quieting a quiet Incident succeeded, want ErrState")
	}

	r.minuteOf(t, 12)
	r.evaluate(t, 5*time.Minute)
	if !quiet() || len(r.raised) != 0 {
		t.Fatalf("with the Severity unchanged: quiet = %v, raised = %v, want quiet and nothing announced", quiet(), r.raised)
	}

	r.minuteOf(t, 30)
	if got := r.evaluate(t, 5*time.Minute); got != "high" {
		t.Fatalf("at 30%% failing: %s, want high", got)
	}
	if quiet() || len(r.raised) != 1 {
		t.Fatalf("after the rise: quiet = %v, raised = %v, want not quiet and the rise announced", quiet(), r.raised)
	}
	rows, err := q.ListIncidentTimeline(r.f.ctx, r.inc.ID)
	if err != nil {
		t.Fatal(err)
	}
	ended := rows[len(rows)-1]
	if ended.Kind != "quiet_ended" || ended.ActorKind != "system" || string(ended.Payload) != `{"severity": "high"}` {
		t.Fatalf("last entry = %+v (%s), want the system's quiet_ended with severity high", ended, ended.Payload)
	}
	if got := kinds(); got[len(got)-3] != "quieted" || got[len(got)-2] != "severity_changed" {
		t.Fatalf("timeline = %v, want quieted, then severity_changed, then quiet_ended", got)
	}

	// Quiet again, resolved quiet, then reopened by hand: reopening clears it.
	if _, err := incidents.Quiet(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	if _, err := incidents.Resolve(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	if !quiet() {
		t.Fatal("resolving ended the quiet, want it left as it was")
	}
	if _, err := incidents.Reopen(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	if quiet() {
		t.Fatal("reopening left the Incident quiet")
	}

	// An unmute by hand names the person.
	if _, err := incidents.Quiet(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	if _, err := incidents.Unquiet(r.f.ctx, q, r.inc.ID, ada); err != nil {
		t.Fatal(err)
	}
	rows, err = q.ListIncidentTimeline(r.f.ctx, r.inc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if e := rows[len(rows)-1]; quiet() || e.Kind != "quiet_ended" || e.ActorKind != "user" || e.ActorLabel != "Ada" {
		t.Fatalf("after unmuting: quiet = %v, last entry %+v, want quiet_ended naming Ada", quiet(), e)
	}
	if _, err := incidents.Unquiet(r.f.ctx, q, r.inc.ID, ada); err == nil {
		t.Fatal("unmuting an Incident that is not quiet succeeded, want ErrState")
	}
}
