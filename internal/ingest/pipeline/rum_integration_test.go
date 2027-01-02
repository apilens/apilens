//go:build integration

package pipeline_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// Every column of rum_events survives the write (ADR 0019), one row per event
// type, and a session sampled at 25% is stored with weight 4.
func TestRumEventsRoundTrip(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()

	project, app, session, view := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	at := time.Now().UTC().Truncate(time.Millisecond)
	base := pipeline.RumEventRow{
		ProjectID: project, AppID: app, Environment: "production", SessionID: session, ViewID: view,
		ViewName: "/orders/{id}", ViewPath: "/orders/42", Release: "web@1.4.2", SDKName: "apilens-browser-sdk/0.1.0",
		Origin: "https://shop.example.com", BrowserName: "Chrome", BrowserVersion: "131", OSName: "macOS", DeviceType: "desktop",
		SamplingWeight: 4,
	}
	with := func(f func(*pipeline.RumEventRow)) pipeline.RumEventRow {
		r := base
		f(&r)
		return r
	}
	rows := []pipeline.RumEventRow{
		with(func(r *pipeline.RumEventRow) {
			r.Type, r.EventID, r.Timestamp = "view", "e-view", at
			r.NavigationType, r.ReferrerHost = "navigate", "www.google.com"
		}),
		with(func(r *pipeline.RumEventRow) {
			r.Type, r.EventID, r.Timestamp = "vital", "e-vital", at.Add(time.Second)
			r.VitalName, r.VitalValue, r.NavigationType = "LCP", 1830.5, "navigate"
		}),
		with(func(r *pipeline.RumEventRow) {
			r.Type, r.EventID, r.Timestamp = "resource", "e-res", at.Add(2*time.Second)
			r.Method, r.URLHost, r.URLPath, r.StatusCode, r.DurationMs = "GET", "api.example.com", "/v1/orders/42", 200, 84.2
			r.TraceID, r.SpanID = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
		}),
		with(func(r *pipeline.RumEventRow) {
			r.Type, r.EventID, r.Timestamp = "error", "e-err", at.Add(3*time.Second)
			r.ErrorType, r.Message, r.Stack, r.Handled = "TypeError", "x is undefined", "at cart.js:1:2", true
			r.Attributes = map[string]string{"component": "cart", "n": "3"}
			r.AttrNumber = map[string]float64{"n": 3}
		}),
	}
	if err := pipeline.ClickHouseInserters(conn).RumEvents(ctx, rows); err != nil {
		t.Fatal(err)
	}

	got := map[string]pipeline.RumEventRow{}
	res, err := conn.Query(ctx, `SELECT project_id, app_id, environment, timestamp, type, event_id, session_id, view_id,
		view_name, view_path, navigation_type, referrer_host, vital_name, vital_value, method, url_host, url_path,
		status_code, duration_ms, trace_id, span_id, error_type, message, stack, handled, attributes, attr_number, release, sdk_name,
		origin, browser_name, browser_version, os_name, device_type, sampling_weight
		FROM rum_events WHERE project_id = ?`, project)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Close() }()
	for res.Next() {
		var r pipeline.RumEventRow
		var handled uint8
		if err := res.Scan(&r.ProjectID, &r.AppID, &r.Environment, &r.Timestamp, &r.Type, &r.EventID, &r.SessionID, &r.ViewID,
			&r.ViewName, &r.ViewPath, &r.NavigationType, &r.ReferrerHost, &r.VitalName, &r.VitalValue, &r.Method, &r.URLHost,
			&r.URLPath, &r.StatusCode, &r.DurationMs, &r.TraceID, &r.SpanID, &r.ErrorType, &r.Message, &r.Stack, &handled,
			&r.Attributes, &r.AttrNumber, &r.Release, &r.SDKName, &r.Origin, &r.BrowserName, &r.BrowserVersion, &r.OSName, &r.DeviceType,
			&r.SamplingWeight); err != nil {
			t.Fatal(err)
		}
		r.Handled = handled == 1
		r.Timestamp = r.Timestamp.UTC()
		got[r.EventID] = r
	}
	if err := res.Err(); err != nil {
		t.Fatal(err)
	}
	if len(got) != len(rows) {
		t.Fatalf("stored %d rows, want %d", len(got), len(rows))
	}
	for _, want := range rows {
		g := got[want.EventID]
		wantAttrs, gotAttrs := want.Attributes, g.Attributes
		want.Attributes, g.Attributes = nil, nil
		if len(gotAttrs) != len(wantAttrs) || gotAttrs["component"] != wantAttrs["component"] {
			t.Errorf("%s attributes = %v, want %v", want.EventID, gotAttrs, wantAttrs)
		}
		if len(g.AttrNumber) != len(want.AttrNumber) || g.AttrNumber["n"] != want.AttrNumber["n"] {
			t.Errorf("%s attr_number = %v, want %v", want.EventID, g.AttrNumber, want.AttrNumber)
		}
		if !g.Timestamp.Equal(want.Timestamp) {
			t.Errorf("%s timestamp = %s, want %s", want.EventID, g.Timestamp, want.Timestamp)
		}
		g.Timestamp = want.Timestamp
		if !rumRowEqual(g, want) {
			t.Errorf("%s:\n got %+v\nwant %+v", want.EventID, g, want)
		}
	}

	// The session and the trace are found through their indexes' columns.
	var n uint64
	if err := conn.QueryRow(ctx, `SELECT count() FROM rum_events WHERE project_id = ? AND session_id = ? AND trace_id = ?`,
		project, session, "4bf92f3577b34da6a3ce929d0e0e4736").Scan(&n); err != nil || n != 1 {
		t.Fatalf("by session and trace: %d, %v", n, err)
	}
}

// rumRowEqual compares two rows whose Attributes were already compared and cleared.
func rumRowEqual(a, b pipeline.RumEventRow) bool {
	a.Attributes, b.Attributes = nil, nil
	return a.ProjectID == b.ProjectID && a.AppID == b.AppID && a.Environment == b.Environment && a.Type == b.Type &&
		a.EventID == b.EventID && a.SessionID == b.SessionID && a.ViewID == b.ViewID && a.ViewName == b.ViewName &&
		a.ViewPath == b.ViewPath && a.NavigationType == b.NavigationType && a.ReferrerHost == b.ReferrerHost &&
		a.VitalName == b.VitalName && a.VitalValue == b.VitalValue && a.Method == b.Method && a.URLHost == b.URLHost &&
		a.URLPath == b.URLPath && a.StatusCode == b.StatusCode && a.DurationMs == b.DurationMs && a.TraceID == b.TraceID &&
		a.SpanID == b.SpanID && a.ErrorType == b.ErrorType && a.Message == b.Message && a.Stack == b.Stack &&
		a.Handled == b.Handled && a.Release == b.Release && a.SDKName == b.SDKName && a.Origin == b.Origin &&
		a.BrowserName == b.BrowserName && a.BrowserVersion == b.BrowserVersion && a.OSName == b.OSName &&
		a.DeviceType == b.DeviceType && a.SamplingWeight == b.SamplingWeight
}
