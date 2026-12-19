//go:build integration

package alerts

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/testutil"
)

// notifyRecorder records the notification jobs the engine inserts.
type notifyRecorder struct{ sent []NotifyArgs }

func (r *notifyRecorder) InsertTx(_ context.Context, _ pgx.Tx, args river.JobArgs, _ *river.InsertOpts) (*rivertype.JobInsertResult, error) {
	r.sent = append(r.sent, args.(NotifyArgs))
	return &rivertype.JobInsertResult{}, nil
}

func (r *notifyRecorder) count(incident uuid.UUID, kind NotificationKind) int {
	n := 0
	for _, s := range r.sent {
		if s.EventID == incident && s.Notification == kind {
			n++
		}
	}
	return n
}

// groupingEngine steps rules one simulated minute at a time against real
// Postgres: a rule is breached or clear in each minute it is stepped, and
// every step is followed by the sweep that auto-resolves quiet Incidents, as
// the periodic evaluation does. Rules notify and resolve at once, so a
// Alert's own timing does not blur the Incident's.
type groupingEngine struct {
	t       *testing.T
	ctx     context.Context
	q       *db.Queries
	pool    *pgxpool.Pool
	ev      *Evaluator
	sent    *notifyRecorder
	project uuid.UUID
	t0      time.Time
	apps    int
}

func newGroupingEngine(t *testing.T) (*groupingEngine, bootstrap.Result) {
	t.Helper()
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	if _, err := pool.Exec(ctx, `UPDATE environments SET is_production = true WHERE project_id = $1 AND name = 'production'`, seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := q.CreateEnvironment(ctx, db.CreateEnvironmentParams{ID: uuid.New(), ProjectID: seed.ProjectID, Name: "staging"}); err != nil {
		t.Fatal(err)
	}
	rec := &notifyRecorder{}
	return &groupingEngine{
		t: t, ctx: ctx, q: q, pool: pool, sent: rec, project: seed.ProjectID,
		ev: NewEvaluator(nil, pool, testutil.Logger(t), nil).WithNotifications(rec),
		t0: time.Now().UTC().Truncate(time.Hour).Add(-6 * time.Hour),
	}, seed
}

func (g *groupingEngine) minute(m int) time.Time { return g.t0.Add(time.Duration(m) * time.Minute) }

func (g *groupingEngine) app(name string) uuid.UUID {
	g.t.Helper()
	row, err := g.q.UpsertApp(g.ctx, db.UpsertAppParams{ID: uuid.New(), ProjectID: g.project, Slug: name, Name: name})
	if err != nil {
		g.t.Fatal(err)
	}
	return row.ID
}

func (g *groupingEngine) rule(app uuid.UUID, env, name string) Rule {
	g.t.Helper()
	every := int32(60)
	row, err := g.q.CreateAlertRule(g.ctx, db.CreateAlertRuleParams{
		ID: uuid.New(), ProjectID: g.project, AppID: app, Environment: env, Name: name,
		Metric: string(MetricTraffic), Condition: string(ConditionGT), Threshold: 0, WindowS: 60, EveryS: &every,
		Filters: []byte("{}"), ChannelIds: []uuid.UUID{}, Enabled: true,
	})
	if err != nil {
		g.t.Fatal(err)
	}
	return Rule{
		ID: row.ID, ProjectID: g.project, AppID: app, Environment: env, Metric: MetricTraffic,
		Condition: ConditionGT, Threshold: 0, WindowS: 60,
	}
}

// step evaluates r at minute m, breached or clear, then sweeps.
func (g *groupingEngine) step(r Rule, m int, breached bool) {
	g.t.Helper()
	value := 0.0
	if breached {
		value = 5
	}
	if _, err := g.ev.record(g.ctx, r, Result{Window: WindowAt(g.minute(m), 60), Breached: breached, Value: &value}, g.minute(m)); err != nil {
		g.t.Fatalf("minute %d: %v", m, err)
	}
	g.sweep(m)
}

// sweep runs only the auto-resolve sweep at minute m.
func (g *groupingEngine) sweep(m int) {
	g.t.Helper()
	if _, err := g.ev.ResolveQuietIncidents(g.ctx, g.minute(m)); err != nil {
		g.t.Fatalf("minute %d sweep: %v", m, err)
	}
}

func (g *groupingEngine) incidents() []db.Incident {
	g.t.Helper()
	rows, err := g.q.ListIncidents(g.ctx, db.ListIncidentsParams{ProjectID: g.project, States: []string{}, RowLimit: 50})
	if err != nil {
		g.t.Fatal(err)
	}
	return rows
}

func (g *groupingEngine) incident(id uuid.UUID) db.Incident {
	g.t.Helper()
	var out db.Incident
	for _, i := range g.incidents() {
		if i.ID == id {
			out = i
		}
	}
	if out.ID == uuid.Nil {
		g.t.Fatalf("incident %s not found", id)
	}
	return out
}

func (g *groupingEngine) only() db.Incident {
	g.t.Helper()
	incs := g.incidents()
	if len(incs) != 1 {
		g.t.Fatalf("incidents = %d, want 1", len(incs))
	}
	return incs[0]
}

func (g *groupingEngine) timeline(id uuid.UUID) []string {
	g.t.Helper()
	rows, err := g.q.ListIncidentTimeline(g.ctx, id)
	if err != nil {
		g.t.Fatal(err)
	}
	kinds := make([]string, len(rows))
	for i, r := range rows {
		kinds[i] = r.Kind
	}
	return kinds
}

func (g *groupingEngine) alertCount(id uuid.UUID) int {
	g.t.Helper()
	alerts, err := g.q.ListIncidentAlerts(g.ctx, &id)
	if err != nil {
		g.t.Fatal(err)
	}
	return len(alerts)
}

func countKind(kinds []string, kind incidents.TimelineKind) int {
	n := 0
	for _, k := range kinds {
		if k == string(kind) {
			n++
		}
	}
	return n
}

func TestIncidentGroupsAlertsOfOneApp(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	a, b := g.rule(seed.AppID, "production", "Errors"), g.rule(seed.AppID, "production", "Latency")
	g.step(a, 0, true)
	for m := 1; m < 4; m++ {
		g.step(a, m, true)
	}
	g.step(b, 4, true) // 4 minutes after the first
	inc := g.only()
	if got := g.alertCount(inc.ID); got != 2 {
		t.Errorf("alerts = %d, want 2", got)
	}
	if n := g.sent.count(inc.ID, NotifyOpened); n != 1 || len(g.sent.sent) != 1 {
		t.Errorf("opened = %d, all notifications = %v, want one opened and nothing else", n, g.sent.sent)
	}
	tl := g.timeline(inc.ID)
	if countKind(tl, incidents.TimelineAlertJoined) != 2 || countKind(tl, incidents.TimelineOpened) != 1 {
		t.Errorf("timeline = %v, want one opened and two alert_joined", tl)
	}
}

func TestIncidentNeverSpansEnvironmentsOrApps(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	other := g.app("admin")
	g.step(g.rule(seed.AppID, "production", "Errors"), 0, true)
	g.step(g.rule(seed.AppID, "staging", "Errors"), 0, true)
	g.step(g.rule(other, "production", "Errors"), 0, true)
	incs := g.incidents()
	if len(incs) != 3 {
		t.Fatalf("incidents = %d, want 3 (production, staging, the other app)", len(incs))
	}
	for _, i := range incs {
		if g.alertCount(i.ID) != 1 {
			t.Errorf("incident %s has %d alerts, want 1", incidents.Reference(i.Ref), g.alertCount(i.ID))
		}
	}
}

func TestIncidentStaysOpenWhileAnyAlertFiresThenResolvesAfterTenMinutes(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	a, b := g.rule(seed.AppID, "production", "Errors"), g.rule(seed.AppID, "production", "Latency")
	for m := 0; m < 4; m++ {
		g.step(a, m, true)
	}
	for m := 2; m < 9; m++ {
		g.step(b, m, true)
	}
	g.step(a, 4, false) // a clears at 4, b still fires
	for m := 5; m < 9; m++ {
		g.step(a, m, false)
	}
	g.step(b, 9, false) // the last Alert clears at minute 9
	var id uuid.UUID
	for m := 10; m <= 19; m++ {
		g.step(a, m, false)
		inc := g.only()
		id = inc.ID
		want := incidents.StateOpen
		if m == 19 {
			want = incidents.StateResolved
		}
		if inc.State != want {
			t.Fatalf("minute %d: state = %s, want %s", m, inc.State, want)
		}
	}
	inc := g.incident(id)
	if inc.ResolvedAt == nil || !inc.ResolvedAt.Equal(g.minute(19)) {
		t.Errorf("resolved_at = %v, want %v", inc.ResolvedAt, g.minute(19))
	}
	if n := g.sent.count(id, NotifyResolved); n != 1 || g.sent.count(id, NotifyOpened) != 1 || len(g.sent.sent) != 2 {
		t.Errorf("notifications = %v, want one opened and one resolved", g.sent.sent)
	}
	tl := g.timeline(id)
	if countKind(tl, incidents.TimelineAlertJoined) != 2 || countKind(tl, incidents.TimelineAlertResolved) != 2 || countKind(tl, incidents.TimelineResolved) != 1 {
		t.Errorf("timeline = %v", tl)
	}
}

func TestAlertFiringAgainInsideAnOpenIncidentJoinsIt(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	r := g.rule(seed.AppID, "production", "Errors")
	g.step(r, 0, true)
	g.step(r, 1, false)
	g.step(r, 5, true) // before the Incident resolved at minute 11
	for m := 6; m < 20; m++ {
		g.step(r, m, true)
	}
	inc := g.only()
	if inc.State != incidents.StateOpen || inc.ReopenCount != 0 || g.alertCount(inc.ID) != 2 {
		t.Errorf("incident = %+v with %d alerts, want one open Incident that was never reopened, with 2 alerts", inc, g.alertCount(inc.ID))
	}
	if len(g.sent.sent) != 1 {
		t.Errorf("notifications = %v, want only the opened one", g.sent.sent)
	}
}

// resolvedIncident fires r at minute 0, clears it at 1, and returns the
// Incident once it auto-resolved at minute 11.
func resolvedIncident(g *groupingEngine, r Rule) db.Incident {
	g.step(r, 0, true)
	for m := 1; m <= 11; m++ {
		g.step(r, m, false)
	}
	inc := g.only()
	if inc.State != incidents.StateResolved || inc.ResolvedAt == nil || !inc.ResolvedAt.Equal(g.minute(11)) {
		g.t.Fatalf("incident = %+v, want resolved at minute 11", inc)
	}
	return inc
}

func TestSameCauseFiringWithinThirtyMinutesReopens(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	r := g.rule(seed.AppID, "production", "Errors")
	first := resolvedIncident(g, r)
	g.step(r, 31, true) // 20 minutes after it resolved
	inc := g.only()
	if inc.ID != first.ID || inc.State != incidents.StateOpen || inc.ReopenCount != 1 || inc.ResolvedAt != nil {
		t.Fatalf("incident = %+v, want the first one reopened once", inc)
	}
	if inc.RecurrenceOf != nil {
		t.Errorf("a reopened Incident is not a Recurrence")
	}
	if n := g.sent.count(inc.ID, NotifyReopened); n != 1 {
		t.Errorf("reopened notifications = %d, want 1 (all: %v)", n, g.sent.sent)
	}
	if countKind(g.timeline(inc.ID), incidents.TimelineReopened) != 1 {
		t.Errorf("timeline = %v, want a reopened entry", g.timeline(inc.ID))
	}
	if g.alertCount(inc.ID) != 2 {
		t.Errorf("alerts = %d, want 2", g.alertCount(inc.ID))
	}
}

// TestQuietIncidentFlapsSilently: an Incident muted until it gets worse that
// resolves and reopens on its own within 30 minutes stays muted, and neither
// the resolution nor the reopening is notified; each is on its Timeline.
func TestQuietIncidentFlapsSilently(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	r := g.rule(seed.AppID, "production", "Errors")
	g.step(r, 0, true)
	opened := g.only()
	if _, err := g.q.SetIncidentQuiet(g.ctx, db.SetIncidentQuietParams{ID: opened.ID, Quiet: true}); err != nil {
		t.Fatal(err)
	}
	for m := 1; m <= 11; m++ {
		g.step(r, m, false)
	}
	g.step(r, 31, true)
	inc := g.only()
	if inc.State != incidents.StateOpen || inc.ReopenCount != 1 || !inc.Quiet {
		t.Fatalf("incident = %+v, want it reopened once and still quiet", inc)
	}
	if n, m := g.sent.count(inc.ID, NotifyResolved), g.sent.count(inc.ID, NotifyReopened); n != 0 || m != 0 {
		t.Errorf("resolved, reopened notifications = %d, %d, want none (all: %v)", n, m, g.sent.sent)
	}
	if n := countKind(g.timeline(inc.ID), incidents.TimelineNotNotified); n != 2 {
		t.Errorf("not_notified entries = %d, want 2: the resolution and the reopening", n)
	}
}

func TestSameCauseFiringAfterThirtyMinutesOpensARecurrence(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	r := g.rule(seed.AppID, "production", "Errors")
	first := resolvedIncident(g, r)
	g.step(r, 56, true) // 45 minutes after it resolved
	incs := g.incidents()
	if len(incs) != 2 {
		t.Fatalf("incidents = %d, want 2", len(incs))
	}
	var next db.Incident
	for _, i := range incs {
		if i.ID != first.ID {
			next = i
		}
	}
	if next.RecurrenceOf == nil || *next.RecurrenceOf != first.ID || next.ReopenCount != 0 {
		t.Fatalf("new incident = %+v, want a Recurrence of %s", next, first.ID)
	}
	if got := g.incident(first.ID); got.State != incidents.StateResolved || got.ReopenCount != 0 {
		t.Errorf("first incident = %+v, want it left resolved", got)
	}
	back, err := g.q.ListIncidentRecurrences(g.ctx, &first.ID)
	if err != nil || len(back) != 1 || back[0].ID != next.ID {
		t.Errorf("recurrences of the first = %v, %v, want the new one", back, err)
	}
	if n := g.sent.count(next.ID, NotifyOpened); n != 1 {
		t.Errorf("opened notifications for the new incident = %d", n)
	}
}

func TestManuallyReopenedIncidentWithNoFiringAlertsStaysOpen(t *testing.T) {
	t.Parallel()
	g, seed := newGroupingEngine(t)
	first := resolvedIncident(g, g.rule(seed.AppID, "production", "Errors"))
	sam := incidents.Actor{UserID: uuid.New(), Label: "Sam"}
	if _, err := g.pool.Exec(g.ctx, `INSERT INTO users (id, email) VALUES ($1, 'sam@example.com')`, sam.UserID); err != nil {
		t.Fatal(err)
	}
	if _, err := incidents.Reopen(g.ctx, g.q, first.ID, sam); err != nil {
		t.Fatal(err)
	}
	for m := 12; m <= 40; m++ {
		g.sweep(m)
	}
	if got := g.incident(first.ID); got.State != incidents.StateOpen || got.ReopenCount != 1 {
		t.Errorf("incident = %+v, want open with reopen count 1", got)
	}
}
