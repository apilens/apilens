//go:build integration

package pipeline_test

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// Every column of rum_replay_segments survives the write (ADR 0020), a large
// payload comes back byte for byte, and a segment sent twice reads as one row:
// the one received last.
func TestRumReplaySegmentsRoundTrip(t *testing.T) {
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

	project, app, session := uuid.New(), uuid.New(), uuid.New()
	at := time.Now().UTC().Truncate(time.Millisecond)
	big := `[{"type":2,"data":{"node":"` + strings.Repeat("x", 1<<20) + `"},"timestamp":1}]`
	rows := []pipeline.RumReplaySegmentRow{
		{ProjectID: project, AppID: app, Environment: "production", SessionID: session, SegmentID: 0,
			FirstTimestamp: at, LastTimestamp: at.Add(5 * time.Second), EventCount: 1, SizeBytes: uint64(len(big)),
			HasFullSnapshot: true, ReplayType: "buffer", Payload: big, Release: "web@1.4.2",
			SDKName: "apilens-browser-sdk/0.2.0", Origin: "https://app.example.com", BrowserName: "Chrome",
			BrowserVersion: "131", OSName: "macOS", DeviceType: "desktop",
			// What the edge copied out for search (ADR 0024).
			Clicks: []pipeline.RumReplayClick{{At: at.Add(time.Second), Target: "button#pay.btn", Text: "Pay now"},
				{At: at.Add(2 * time.Second), Target: "a.nav"}},
			Console: []pipeline.RumReplayConsoleLine{{At: at.Add(3 * time.Second), Level: "error", Message: "payment declined"}}},
		{ProjectID: project, AppID: app, Environment: "production", SessionID: session, SegmentID: 1,
			FirstTimestamp: at.Add(5 * time.Second), LastTimestamp: at.Add(10 * time.Second), EventCount: 2,
			SizeBytes: 9, ReplayType: "buffer", Payload: `[{"a":1}]`},
		// Its events are in the object store (ADR 0021): the row keeps the key.
		{ProjectID: project, AppID: app, Environment: "production", SessionID: session, SegmentID: 2,
			FirstTimestamp: at.Add(10 * time.Second), LastTimestamp: at.Add(15 * time.Second), EventCount: 3,
			SizeBytes: 4096, ReplayType: "buffer", PayloadKey: "p/2026-10-22/s/000002.json.zst"},
	}
	insert := pipeline.ClickHouseInserters(conn).RumReplaySegments
	if err := insert(ctx, rows); err != nil {
		t.Fatalf("insert: %v", err)
	}

	got := map[uint32]pipeline.RumReplaySegmentRow{}
	read := func() {
		t.Helper()
		clear(got)
		res, err := conn.Query(ctx, `SELECT project_id, app_id, environment, session_id, segment_id, first_timestamp,
			last_timestamp, event_count, size_bytes, has_full_snapshot, replay_type, payload, payload_key, release, sdk_name, origin,
			browser_name, browser_version, os_name, device_type, click_at, click_target, click_text, console_at,
			console_level, console_message
			FROM rum_replay_segments FINAL WHERE project_id = ? AND session_id = ? ORDER BY segment_id`, project, session)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = res.Close() }()
		for res.Next() {
			var (
				r                      pipeline.RumReplaySegmentRow
				full                   uint8
				clickAt, lineAt        []time.Time
				clickTarget, clickText []string
				lineLevel, lineMessage []string
			)
			if err := res.Scan(&r.ProjectID, &r.AppID, &r.Environment, &r.SessionID, &r.SegmentID, &r.FirstTimestamp,
				&r.LastTimestamp, &r.EventCount, &r.SizeBytes, &full, &r.ReplayType, &r.Payload, &r.PayloadKey, &r.Release, &r.SDKName,
				&r.Origin, &r.BrowserName, &r.BrowserVersion, &r.OSName, &r.DeviceType, &clickAt, &clickTarget, &clickText,
				&lineAt, &lineLevel, &lineMessage); err != nil {
				t.Fatal(err)
			}
			for i := range clickAt {
				r.Clicks = append(r.Clicks, pipeline.RumReplayClick{At: clickAt[i].UTC(), Target: clickTarget[i], Text: clickText[i]})
			}
			for i := range lineAt {
				r.Console = append(r.Console, pipeline.RumReplayConsoleLine{At: lineAt[i].UTC(), Level: lineLevel[i], Message: lineMessage[i]})
			}
			r.HasFullSnapshot = full == 1
			r.FirstTimestamp, r.LastTimestamp = r.FirstTimestamp.UTC(), r.LastTimestamp.UTC()
			got[r.SegmentID] = r
		}
		if err := res.Err(); err != nil {
			t.Fatal(err)
		}
	}
	read()
	if len(got) != len(rows) {
		t.Fatalf("read %d segments, want %d", len(got), len(rows))
	}
	for _, want := range rows {
		if g := got[want.SegmentID]; !reflect.DeepEqual(g, want) {
			g.Payload, want.Payload = "", ""
			t.Errorf("segment %d = %+v, want %+v (payloads compared, not shown)", want.SegmentID, g, want)
		}
	}

	// The browser retried segment 1 after a lost answer, with the same content
	// re-encoded: one row is read, the later one.
	again := rows[1]
	again.Payload, again.SizeBytes = `[{"a":2}]`, 9
	if err := insert(ctx, []pipeline.RumReplaySegmentRow{again}); err != nil {
		t.Fatalf("second insert: %v", err)
	}
	read()
	if len(got) != 3 || got[1].Payload != again.Payload {
		t.Fatalf("after a resend: %d segments, segment 1 payload %q; want 3 and %q", len(got), got[1].Payload, again.Payload)
	}
}
