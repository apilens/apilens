//go:build integration

package alerts

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
)

// rollup records the rollups of perStep requests to the endpoint at every
// step-th minute of [from, to), as ingest would have: one row of the minute
// rollup per minute and one of the hour rollup per hour.
func (e *detectorEnv) rollup(from, to, step int, endpoint string, perStep int) {
	e.t.Helper()
	method, path, _ := strings.Cut(endpoint, " ")
	ctx := context.Background()
	const states = "quantilesTDigestState(0.5, 0.75, 0.9, 0.95, 0.99)(toFloat64(1))"
	n := (to - from + step - 1) / step
	if err := e.conn.Exec(ctx, `INSERT INTO api_requests_1m (project_id, app_id, environment, path, method, bucket, requests, latency)
SELECT ?, ?, 'production', ?, ?, addMinutes(toDateTime(?, 'UTC'), number * ?), ?, `+states+`
FROM numbers(?) GROUP BY number`, e.seed.ProjectID, e.seed.AppID, path, method, e.minute(from), step, uint64(perStep), uint64(n)); err != nil {
		e.t.Fatal(err)
	}
	hours := (to - from + 59) / 60
	perHour := uint64(perStep) * uint64(60/step)
	if err := e.conn.Exec(ctx, `INSERT INTO api_requests_1h (project_id, app_id, environment, path, method, bucket, requests, latency)
SELECT ?, ?, 'production', ?, ?, addHours(toStartOfHour(toDateTime(?, 'UTC')), number), ?, `+states+`
FROM numbers(?) GROUP BY number`, e.seed.ProjectID, e.seed.AppID, path, method, e.minute(from), perHour, uint64(hours)); err != nil {
		e.t.Fatal(err)
	}
}

// trafficAlerts are the Traffic drop Alerts by endpoint ("" for the app).
func (e *detectorEnv) trafficAlerts() map[string]db.AlertEvent {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT coalesce(endpoint, ''), value, baseline FROM alert_events WHERE detector = 'traffic_drop'`)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]db.AlertEvent{}
	for rows.Next() {
		var (
			endpoint string
			ev       db.AlertEvent
		)
		if err := rows.Scan(&endpoint, &ev.Value, &ev.Baseline); err != nil {
			e.t.Fatal(err)
		}
		out[endpoint] = ev
	}
	return out
}

func (e *detectorEnv) runRange(from, to int) {
	e.t.Helper()
	for m := from; m <= to; m++ {
		e.run(m)
	}
}

const history = 26 * 60 // minutes of Baseline before the scenario

// TestTrafficDropEndpoint: an endpoint at 300 requests a minute dropping to
// 20 raises an Alert showing the observed and expected rate per minute.
func TestTrafficDropEndpoint(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.rollup(-history, 0, 1, "GET /orders", 300)
	e.traffic(0, 10, "GET /orders", 20, 0)
	e.runRange(1, 6)

	alerts := e.trafficAlerts()
	ev, ok := alerts["GET /orders"]
	if !ok {
		t.Fatalf("no Traffic drop Alert for the endpoint: %+v", alerts)
	}
	if ev.Baseline == nil || *ev.Baseline < 290 || *ev.Baseline > 300 || ev.Value > 60 {
		t.Errorf("observed %v requests a minute against %v, want a few against about 300", ev.Value, ev.Baseline)
	}
	if _, ok := alerts[""]; !ok {
		t.Errorf("the app's own traffic fell too: no app-level Alert in %+v", alerts)
	}
	if incs := e.incidents(); len(incs) != 1 {
		t.Fatalf("%d incidents, want one for the endpoint and the app", len(incs))
	}
}

// TestTrafficDropResolves: the Alert resolves once the traffic is back.
func TestTrafficDropResolves(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.rollup(-history, 0, 1, "GET /orders", 300)
	e.traffic(0, 5, "GET /orders", 10, 0)
	e.traffic(5, 20, "GET /orders", 300, 0)
	e.runRange(5, 5)
	if n := len(e.trafficAlerts()); n == 0 {
		t.Fatal("no Alert while the traffic is down")
	}
	e.runRange(6, 14)
	var open int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM alert_events WHERE detector = 'traffic_drop' AND state = 'triggered'`).Scan(&open); err != nil {
		t.Fatal(err)
	}
	if open != 0 {
		t.Fatalf("%d Alerts still open after the traffic returned", open)
	}
}

// TestTrafficDropQuietEndpoint: an endpoint expecting 2 requests an hour
// that goes quiet raises nothing.
func TestTrafficDropQuietEndpoint(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.rollup(-history, 0, 30, "GET /rare", 1)
	e.runRange(1, 12)
	if n := len(e.trafficAlerts()); n != 0 {
		t.Fatalf("%d Alerts for a quiet endpoint going quiet", n)
	}
}

// TestTrafficDropSilentApp: an app that normally reports and sends nothing
// for 5 minutes raises an app-level Alert.
func TestTrafficDropSilentApp(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.rollup(-history, 0, 1, "GET /orders", 40)
	e.rollup(-history, 0, 1, "GET /checkout", 20)
	e.run(3) // 2 of the 5 minutes of the window still had traffic
	if _, ok := e.trafficAlerts()[""]; ok {
		t.Fatal("an Alert before the app had been silent for 5 minutes")
	}
	e.run(5)
	app, ok := e.trafficAlerts()[""]
	if !ok {
		t.Fatalf("no app-level Alert after 5 silent minutes: %+v", e.trafficAlerts())
	}
	if app.Value != 0 {
		t.Errorf("observed %v requests a minute, want 0", app.Value)
	}
}

// TestTrafficDropLearningPeriod: an app younger than 24 hours is never judged.
func TestTrafficDropLearningPeriod(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.rollup(-4*60, 0, 1, "GET /orders", 300)
	e.runRange(1, 10)
	if n := len(e.trafficAlerts()); n != 0 {
		t.Fatalf("%d Alerts in the Learning period", n)
	}
}

// TestTrafficDropSameHourOfWeek: with 4 weeks of history the Baseline is the
// same hour of the week, not the busier trailing day.
func TestTrafficDropSameHourOfWeek(t *testing.T) {
	t.Parallel()
	week := 7 * 24 * 60
	seeded := func(t *testing.T, sameHour int) *detectorEnv {
		e := newDetectorEnv(t)
		// Busy trailing day, but the same hour on earlier weeks is quiet: 20 a
		// minute. The previous 22 days are as quiet.
		e.rollup(-22*24*60, -24*60, 1, "GET /orders", 20)
		e.rollup(-24*60, 0, 1, "GET /orders", 300)
		for w := 1; w <= 4; w++ {
			e.rollup(-w*week, -w*week+60, 1, "GET /orders", sameHour)
		}
		return e
	}
	t.Run("traffic at the usual level for the hour raises nothing", func(t *testing.T) {
		e := seeded(t, 20)
		e.traffic(0, 10, "GET /orders", 20, 0)
		e.runRange(1, 8)
		if n := len(e.trafficAlerts()); n != 0 {
			t.Fatalf("%d Alerts for the usual traffic of the hour", n)
		}
	})
	t.Run("a drop against the same hour raises an Alert", func(t *testing.T) {
		e := seeded(t, 200)
		e.traffic(0, 10, "GET /orders", 20, 0)
		e.runRange(1, 8)
		if _, ok := e.trafficAlerts()["GET /orders"]; !ok {
			t.Fatal("no Alert for a drop from 200 to 20 a minute")
		}
	})
}

// fakeIngestHealth reports the projects set in degraded.
type fakeIngestHealth struct {
	degraded map[uuid.UUID]bool
	err      error
}

func (f *fakeIngestHealth) Degraded(_ context.Context, project uuid.UUID, _ time.Time) (bool, error) {
	return f.degraded[project], f.err
}

// TestTrafficDropIngestHoldback: with ingest trouble reported for the
// project the silent app raises nothing; once ingest recovers the condition,
// which persists, is evaluated normally.
func TestTrafficDropIngestHoldback(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	health := &fakeIngestHealth{degraded: map[uuid.UUID]bool{e.seed.ProjectID: true}}
	e.evaluator.WithIngestHealth(health)
	e.rollup(-history, 0, 1, "GET /orders", 60)

	e.runRange(5, 9)
	if n := len(e.trafficAlerts()); n != 0 {
		t.Fatalf("%d Traffic drop Alerts while ingest is degraded", n)
	}

	health.degraded[e.seed.ProjectID] = false
	e.runRange(10, 10)
	if _, ok := e.trafficAlerts()[""]; !ok {
		t.Fatal("silence that persists after ingest recovered raised no Alert")
	}
}

// TestTrafficDropIngestHealthUnreadable: an unreadable signal is not a
// reason to stay quiet.
func TestTrafficDropIngestHealthUnreadable(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.evaluator.WithIngestHealth(&fakeIngestHealth{err: errors.New("valkey down")})
	e.rollup(-history, 0, 1, "GET /orders", 60)
	e.runRange(5, 6)
	if _, ok := e.trafficAlerts()[""]; !ok {
		t.Fatal("no Alert when the ingest health could not be read")
	}
}

// TestUptimeIngestHoldback: while ingest is degraded a silent environment is
// not marked down; after recovery it is, when it is still silent.
func TestUptimeIngestHoldback(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	ctx := context.Background()
	health := &fakeIngestHealth{degraded: map[uuid.UUID]bool{}}
	checker := NewUptimeChecker(e.pool, e.evaluator.logger, prometheus.NewRegistry()).WithIngestHealth(health)
	last := e.t0
	if err := e.q.UpsertAppInstance(ctx, db.UpsertAppInstanceParams{
		AppID: e.seed.AppID, Environment: "production", InstanceID: "i-1", ProjectID: e.seed.ProjectID,
		SdkName: "apilens-python", SdkVersion: "1.0.0", Stats: []byte(`{}`), SeenAt: last,
	}); err != nil {
		t.Fatal(err)
	}
	uptimeAlerts := func() int {
		var n int
		if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM alert_events WHERE kind = 'uptime'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if _, err := checker.RunOnce(ctx, last.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	health.degraded[e.seed.ProjectID] = true
	if _, err := checker.RunOnce(ctx, last.Add(10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if n := uptimeAlerts(); n != 0 {
		t.Fatalf("%d uptime Alerts while ingest is degraded", n)
	}
	health.degraded[e.seed.ProjectID] = false
	if _, err := checker.RunOnce(ctx, last.Add(11*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if n := uptimeAlerts(); n != 1 {
		t.Fatalf("%d uptime Alerts after ingest recovered, want 1", n)
	}
}

// TestTrafficDropHonoursExclusions: an excluded endpoint raises no Alert while
// the app's own drop still does; an excluded app raises nothing.
func TestTrafficDropHonoursExclusions(t *testing.T) {
	t.Parallel()
	t.Run("endpoint", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.rollup(-history, 0, 1, "GET /orders", 300)
		e.exclude("traffic_drop", "endpoint", "GET /orders")
		e.traffic(0, 10, "GET /orders", 20, 0)
		e.runRange(1, 6)
		alerts := e.trafficAlerts()
		if _, ok := alerts["GET /orders"]; ok {
			t.Errorf("Alert for an excluded endpoint: %+v", alerts)
		}
		if _, ok := alerts[""]; !ok {
			t.Errorf("no app-level Alert: %+v", alerts)
		}
	})
	t.Run("app", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.rollup(-history, 0, 1, "GET /orders", 300)
		e.exclude("traffic_drop", "app", "")
		e.traffic(0, 10, "GET /orders", 20, 0)
		e.runRange(1, 6)
		if alerts := e.trafficAlerts(); len(alerts) != 0 {
			t.Errorf("Alerts for an excluded app: %+v", alerts)
		}
	})
}

// TestTrafficDropHonoursMutes: a drop during a Mute opens a muted Incident with
// a "Mute active" Timeline entry and notifies nobody.
func TestTrafficDropHonoursMutes(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.rollup(-history, 0, 1, "GET /orders", 300)
	e.mute("traffic_drop", nil, e.minute(-5), e.minute(120))
	e.rollup(0, 10, 1, "GET /orders", 20)
	e.runRange(1, 6)
	incs := e.incidents()
	if len(incs) != 1 || !incs[0].Muted {
		t.Fatalf("incidents = %+v, want one muted Incident", incs)
	}
	if kinds := e.timelineKinds(incs[0]); !contains(kinds, string(incidents.TimelineMuteActive)) {
		t.Errorf("Timeline = %v, want a mute_active entry", kinds)
	}
	for i := range e.receivers {
		if got := e.webhookTypes(i); got != "" {
			t.Errorf("channel %d got %q during the Mute, want nothing", i, got)
		}
	}
}
