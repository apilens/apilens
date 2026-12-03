package alerts

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

func TestIsDown(t *testing.T) {
	now := time.Date(2026, 11, 4, 10, 0, 0, 0, time.UTC)
	for gap, want := range map[time.Duration]bool{
		0:                                 false,
		HeartbeatInterval:                 false,
		2*HeartbeatInterval + time.Second: false,
		UptimeDownAfter:                   false, // three intervals exactly: not yet
		UptimeDownAfter + time.Second:     true,
		time.Hour:                         true,
	} {
		if got := IsDown(now.Add(-gap), now); got != want {
			t.Errorf("gap %s: down = %v, want %v", gap, got, want)
		}
	}
}

func TestUptimeStep(t *testing.T) {
	t0 := time.Date(2026, 11, 4, 10, 0, 0, 0, time.UTC)
	minute := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	never := UptimeState{Status: UptimeUp, Since: t0}
	up := UptimeState{Status: UptimeUp, Since: t0, Checked: true}
	down := UptimeState{Status: UptimeDown, Since: t0, Checked: true}
	for _, c := range []struct {
		name     string
		prev     UptimeState
		lastSeen time.Time
		now      time.Time
		want     UptimeState
		action   Action
	}{
		{"first check, reporting", never, minute(0), minute(1), UptimeState{UptimeUp, minute(1), true}, ActionNone},
		// Never seen up: no event for a gap that predates monitoring.
		{"first check, already silent", never, minute(0), minute(10), UptimeState{UptimeDown, minute(0), true}, ActionNone},
		{"up, reporting", up, minute(5), minute(6), up, ActionNone},
		{"up, two missed heartbeats", up, minute(5), minute(7), up, ActionNone},
		{"up, gap: down since the last heartbeat", up, minute(5), minute(9), UptimeState{UptimeDown, minute(5), true}, ActionTrigger},
		{"down, still silent", down, minute(0), minute(30), down, ActionNone},
		{"down, reporting again: resolved at that heartbeat", down, minute(29), minute(30), UptimeState{UptimeUp, minute(29), true}, ActionResolve},
		{"unknown status is up", UptimeState{Status: "paused", Since: t0, Checked: true}, minute(5), minute(6), UptimeState{UptimeUp, minute(6), true}, ActionNone},
	} {
		got, action := UptimeStep(c.prev, c.lastSeen, c.now)
		if got != c.want || action != c.action {
			t.Errorf("%s: %+v %v, want %+v %v", c.name, got, action, c.want, c.action)
		}
	}
}

// fakeUptimeTx is an in-memory UptimeTxStore.
type fakeUptimeTx struct {
	fakeIncidents
	monitor *db.UptimeMonitor
	events  []db.AlertEvent
	failAt  string
}

func (f *fakeUptimeTx) SetAlertEventIncident(_ context.Context, a db.SetAlertEventIncidentParams) error {
	for i, e := range f.events {
		if e.ID == a.ID {
			f.events[i].IncidentID, f.events[i].SourceName = a.IncidentID, a.SourceName
		}
	}
	return nil
}

func (f *fakeUptimeTx) CountTriggeredIncidentAlerts(_ context.Context, id *uuid.UUID) (int64, error) {
	return countTriggered(f.events, id), nil
}

func (f *fakeUptimeTx) EnsureUptimeMonitor(_ context.Context, a db.EnsureUptimeMonitorParams) (db.UptimeMonitor, error) {
	if f.monitor == nil {
		f.monitor = &db.UptimeMonitor{AppID: a.AppID, Environment: a.Environment, ProjectID: a.ProjectID, Status: "up"}
	}
	return *f.monitor, nil
}

func (f *fakeUptimeTx) UpdateUptimeMonitorStatus(_ context.Context, a db.UpdateUptimeMonitorStatusParams) error {
	if f.failAt == "update" {
		return errors.New("boom")
	}
	at := a.CheckedAt
	f.monitor.Status, f.monitor.StatusSince, f.monitor.CheckedAt = a.Status, a.StatusSince, &at
	return nil
}

func (f *fakeUptimeTx) GetOpenUptimeEvent(_ context.Context, a db.GetOpenUptimeEventParams) (db.AlertEvent, error) {
	for _, e := range f.events {
		if *e.MonitorAppID == a.AppID && *e.MonitorEnvironment == a.Environment && e.State == "triggered" {
			return e, nil
		}
	}
	return db.AlertEvent{}, pgx.ErrNoRows
}

func (f *fakeUptimeTx) OpenUptimeEvent(_ context.Context, a db.OpenUptimeEventParams) (db.AlertEvent, error) {
	app, env := a.AppID, a.Environment
	e := db.AlertEvent{ID: a.ID, Kind: "uptime", MonitorAppID: &app, MonitorEnvironment: &env, State: "triggered", Value: a.Value, StartedAt: a.StartedAt}
	f.events = append(f.events, e)
	return e, nil
}

func (f *fakeUptimeTx) ResolveAlertEvent(_ context.Context, a db.ResolveAlertEventParams) (db.AlertEvent, error) {
	for i, e := range f.events {
		if e.ID == a.ID && e.State == "triggered" {
			end := a.EndedAt
			f.events[i].State, f.events[i].EndedAt = "resolved", &end
			return f.events[i], nil
		}
	}
	return db.AlertEvent{}, pgx.ErrNoRows
}

func TestRecordUptime(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 11, 4, 10, 0, 30, 0, time.UTC)
	at := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	target := func(lastSeen time.Time) UptimeTarget {
		return UptimeTarget{ProjectID: testProjectID, AppID: testAppID, Environment: "production", LastSeenAt: lastSeen}
	}

	t.Run("SDK stops: down within four minutes, then up again", func(t *testing.T) {
		f := &fakeUptimeTx{}
		// Heartbeats every minute until minute 2, then the SDK stops.
		var opened time.Time
		for m := 0; m <= 8; m++ {
			last := at(min(m, 2))
			tr, err := recordUptime(ctx, f, target(last), at(m).Add(10*time.Second))
			if err != nil {
				t.Fatal(err)
			}
			if tr.Action == ActionTrigger {
				opened = at(m).Add(10 * time.Second)
			}
		}
		if len(f.events) != 1 {
			t.Fatalf("events = %d, want 1", len(f.events))
		}
		e := f.events[0]
		if !e.StartedAt.Equal(at(2)) || e.State != "triggered" {
			t.Errorf("event = %+v", e)
		}
		if gap := opened.Sub(at(2)); gap > 4*time.Minute {
			t.Errorf("down reported %s after the last heartbeat, want within 4m", gap)
		}
		if e.Value < UptimeDownAfter.Seconds() {
			t.Errorf("value = %v, want the seconds since the last heartbeat", e.Value)
		}
		tr, err := recordUptime(ctx, f, target(at(20)), at(20).Add(5*time.Second))
		if err != nil || tr.Action != ActionResolve || tr.Event == nil {
			t.Fatalf("back up: %+v, %v", tr, err)
		}
		if f.events[0].State != "resolved" || !f.events[0].EndedAt.Equal(at(20)) {
			t.Errorf("resolved event = %+v", f.events[0])
		}
		if f.monitor.Status != "up" || !f.monitor.StatusSince.Equal(at(20)) {
			t.Errorf("monitor = %+v", f.monitor)
		}
	})

	t.Run("down opens an Incident, up resolves it", func(t *testing.T) {
		f := &fakeUptimeTx{}
		if _, err := recordUptime(ctx, f, target(at(0)), at(1)); err != nil {
			t.Fatal(err)
		}
		down, err := recordUptime(ctx, f, target(at(0)), at(5))
		if err != nil || down.Incident == nil || down.Incident.Kind != NotifyOpened || !down.Incident.At.Equal(at(5)) {
			t.Fatalf("down: %+v, %v", down, err)
		}
		if len(f.incidents) != 1 || f.incidents[0].Title != "No heartbeats on Storefront · production" ||
			f.events[0].IncidentID == nil || *f.events[0].IncidentID != f.incidents[0].ID || f.events[0].SourceName != "No heartbeats" {
			t.Fatalf("incidents %+v, event %+v", f.incidents, f.events[0])
		}
		if got := f.timelineKinds(); !slices.Equal(got, []string{"opened/uptime", "alert_joined/uptime"}) {
			t.Errorf("timeline = %v", got)
		}
		if tr, err := recordUptime(ctx, f, target(at(0)), at(6)); err != nil || tr.Incident != nil {
			t.Errorf("still down: %+v, %v", tr, err)
		}
		up, err := recordUptime(ctx, f, target(at(20)), at(21))
		if err != nil || up.Incident == nil || up.Incident.Kind != NotifyResolved || up.Incident.ID != f.incidents[0].ID {
			t.Fatalf("up: %+v, %v", up, err)
		}
		if f.incidents[0].State != "resolved" {
			t.Errorf("incident = %+v", f.incidents[0])
		}
		if got := f.timelineKinds(); !slices.Equal(got[2:], []string{"alert_resolved/uptime", "resolved/system"}) {
			t.Errorf("timeline = %v", got)
		}
	})

	t.Run("retried check changes nothing", func(t *testing.T) {
		f := &fakeUptimeTx{}
		if _, err := recordUptime(ctx, f, target(at(0)), at(1)); err != nil {
			t.Fatal(err)
		}
		if _, err := recordUptime(ctx, f, target(at(0)), at(5)); err != nil {
			t.Fatal(err)
		}
		tr, err := recordUptime(ctx, f, target(at(0)), at(5))
		if err != nil || !tr.Replayed || tr.Event != nil || len(f.events) != 1 {
			t.Errorf("retry: %+v, %v, events %d", tr, err, len(f.events))
		}
	})

	t.Run("mute is reported, the event still recorded", func(t *testing.T) {
		f := &fakeUptimeTx{monitor: &db.UptimeMonitor{AppID: testAppID, Environment: "production", Status: "up", Muted: true}}
		if _, err := recordUptime(ctx, f, target(at(0)), at(1)); err != nil {
			t.Fatal(err)
		}
		tr, err := recordUptime(ctx, f, target(at(0)), at(5))
		if err != nil || tr.Action != ActionTrigger || !tr.Muted || len(f.events) != 1 {
			t.Errorf("muted: %+v, %v, events %d", tr, err, len(f.events))
		}
	})

	t.Run("an open event is reused", func(t *testing.T) {
		app, env := testAppID, "production"
		open := db.AlertEvent{ID: uuid.New(), Kind: "uptime", MonitorAppID: &app, MonitorEnvironment: &env, State: "triggered", StartedAt: at(0)}
		checked := at(1)
		f := &fakeUptimeTx{
			monitor: &db.UptimeMonitor{AppID: app, Environment: env, Status: "up", StatusSince: at(0), CheckedAt: &checked},
			events:  []db.AlertEvent{open},
		}
		tr, err := recordUptime(ctx, f, target(at(0)), at(5))
		if err != nil || tr.Event == nil || tr.Event.ID != open.ID || len(f.events) != 1 {
			t.Errorf("trigger with open event: %+v, %v", tr, err)
		}
	})

	t.Run("failed write returns an error", func(t *testing.T) {
		f := &fakeUptimeTx{failAt: "update"}
		if _, err := recordUptime(ctx, f, target(at(0)), at(1)); err == nil {
			t.Error("no error")
		}
	})
}
