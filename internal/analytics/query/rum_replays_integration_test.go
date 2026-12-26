//go:build integration

package query_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/features/replaystore"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestRumReplays drives the three session replay reads (ADR 0020) over:
//
//	whole   3 segments (0 sent twice), a session recording with 2 page
//	        views, 3 calls (one 500, one without a response) and 1 error
//	holed   segments 0 and 2 of a buffer recording in staging: not playable
//	old     one segment 3 hours ago, outside a 1 hour window
//	theirs  another project's recording
func TestRumReplays(t *testing.T) {
	store := replaystore.NewMemory()
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t, func(s *query.Service) { s.WithReplayStore(store) })
	now := time.Now().UTC().Truncate(time.Millisecond)
	whole, holed, old, other := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	segment := func(session uuid.UUID, id uint32, start time.Time, payload string) pipeline.RumReplaySegmentRow {
		return pipeline.RumReplaySegmentRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", SessionID: session,
			SegmentID: id, FirstTimestamp: start, LastTimestamp: start.Add(5 * time.Second), EventCount: 2, SizeBytes: uint64(len(payload)),
			HasFullSnapshot: id == 0, ReplayType: "session", Payload: payload, Release: "web@1.4.2", SDKName: "apilens-browser-sdk/0.2.0",
			Origin: "https://app.example.com", BrowserName: "Chrome", BrowserVersion: "131", OSName: "macOS", DeviceType: "desktop"}
	}
	t0 := now.Add(-10 * time.Minute)
	insert := pipeline.ClickHouseInserters(conn).RumReplaySegments
	// The first copy of segment 0: replaced by the one sent again below.
	if err := insert(ctx, []pipeline.RumReplaySegmentRow{segment(whole, 0, t0, `[{"type":4},{"type":0}]`)}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	h0, h2 := segment(holed, 0, t0.Add(time.Minute), `[{"type":4},{"type":2}]`), segment(holed, 2, t0.Add(2*time.Minute), `[{"type":3}]`)
	h0.Environment, h0.ReplayType, h2.Environment, h2.ReplayType = "staging", "buffer", "staging", "buffer"
	foreign := segment(other, 0, t0, `[{"type":4},{"type":2,"secret":true}]`)
	foreign.ProjectID, foreign.AppID = theirs.ProjectID, theirs.AppID
	// What the edge copied out of the events for search (ADR 0024).
	w1, w2 := segment(whole, 1, t0.Add(5*time.Second), `[{"type":3,"n":1}]`), segment(whole, 2, t0.Add(10*time.Second), `[{"type":3,"n":2}]`)
	w1.Clicks = []pipeline.RumReplayClick{{At: t0.Add(6 * time.Second), Target: "a.nav", Text: "Orders"},
		{At: t0.Add(7 * time.Second), Target: "button#pay.btn.primary", Text: "Pay now"}}
	w2.Clicks = []pipeline.RumReplayClick{{At: t0.Add(11 * time.Second), Target: "button#pay.btn.primary", Text: "Pay now"}}
	w2.Console = []pipeline.RumReplayConsoleLine{{At: t0.Add(12 * time.Second), Level: "log", Message: "retrying charge"},
		{At: t0.Add(13 * time.Second), Level: "error", Message: "Payment declined: card_expired"}}
	h0.Console = []pipeline.RumReplayConsoleLine{{At: t0.Add(61 * time.Second), Level: "warn", Message: "payment form is slow"}}
	aged := segment(old, 0, now.Add(-3*time.Hour), `[{"type":4},{"type":2}]`)
	aged.Clicks = []pipeline.RumReplayClick{{At: now.Add(-3 * time.Hour), Target: "button#pay", Text: "Pay now"}}
	foreign.Clicks = []pipeline.RumReplayClick{{At: t0, Target: "button#pay", Text: "Pay now"}}
	rows := []pipeline.RumReplaySegmentRow{segment(whole, 0, t0, `[{"type":4},{"type":2}]`), w1, w2, h0, h2, aged, foreign}
	if err := insert(ctx, rows); err != nil {
		t.Fatal(err)
	}

	n := 0
	event := func(typ string, at time.Time, view uuid.UUID) pipeline.RumEventRow {
		n++
		return pipeline.RumEventRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Type: typ,
			EventID: fmt.Sprintf("e%d", n), SessionID: whole, ViewID: view, ViewName: "/orders/{id}", ViewPath: "/orders/42", SamplingWeight: 1}
	}
	call := func(at time.Time, view uuid.UUID, status uint16, trace string) pipeline.RumEventRow {
		e := event("resource", at, view)
		e.Method, e.URLHost, e.URLPath, e.StatusCode, e.DurationMs, e.TraceID = "POST", "api.example.com", "/v1/charge", status, 120.456, trace
		return e
	}
	v1, v2 := uuid.New(), uuid.New()
	// The session began two minutes before its recording did.
	first := event("view", t0.Add(-2*time.Minute), v1)
	first.ViewName, first.ViewPath = "/", "/"
	failure := event("error", t0.Add(4*time.Second), v2)
	failure.ErrorType, failure.Message, failure.Handled = "TypeError", "x is undefined", true
	vital := event("vital", t0.Add(time.Second), v2)
	vital.VitalName, vital.VitalValue = "LCP", 1200
	stranger := event("view", t0, uuid.New())
	stranger.ProjectID, stranger.AppID = theirs.ProjectID, theirs.AppID
	events := []pipeline.RumEventRow{first, event("view", t0, v2), call(t0.Add(time.Second), v2, 200, "0af7651916cd43dd8448eb211c80319c"),
		call(t0.Add(2*time.Second), v2, 500, ""), call(t0.Add(3*time.Second), v2, 0, ""), failure, vital, stranger}
	if err := pipeline.ClickHouseInserters(conn).RumEvents(ctx, events); err != nil {
		t.Fatal(err)
	}

	type replay struct {
		SessionID      string    `json:"session_id"`
		AppID          string    `json:"app_id"`
		Environment    string    `json:"environment"`
		ReplayType     string    `json:"replay_type"`
		StartedAt      time.Time `json:"started_at"`
		EndedAt        time.Time `json:"ended_at"`
		DurationMs     int64     `json:"duration_ms"`
		Segments       uint64    `json:"segments"`
		RecorderEvents uint64    `json:"recorder_events"`
		SizeBytes      uint64    `json:"size_bytes"`
		Playable       bool      `json:"playable"`
		Live           bool      `json:"live"`
		Release        string    `json:"release"`
		BrowserName    string    `json:"browser_name"`
		DeviceType     string    `json:"device_type"`
		Views          uint64    `json:"views"`
		Calls          uint64    `json:"calls"`
		FailedCalls    uint64    `json:"failed_calls"`
		Errors         uint64    `json:"errors"`
		FirstView      string    `json:"first_view"`
		FirstPath      string    `json:"first_path"`
		Match          *struct {
			Kind     string    `json:"kind"`
			At       time.Time `json:"at"`
			OffsetMs int64     `json:"offset_ms"`
			Target   string    `json:"target"`
			Level    string    `json:"level"`
			Text     string    `json:"text"`
		} `json:"match"`
	}
	type list struct {
		Replays []replay `json:"replays"`
		Total   uint64   `json:"total"`
		More    bool     `json:"more"`
	}
	read := func(key, query string) list {
		t.Helper()
		var l list
		if code := get(key, "/api/v1/rum/replays?range=1h"+query, &l); code != http.StatusOK {
			t.Fatalf("%s = %d", query, code)
		}
		return l
	}
	ids := func(l list) string {
		names := map[string]string{whole.String(): "whole", holed.String(): "holed", old.String(): "old", other.String(): "theirs"}
		s := []string{}
		for _, r := range l.Replays {
			s = append(s, names[r.SessionID])
		}
		return strings.Join(s, ",")
	}

	all := read(mine.ReadKey, "")
	// The latest started first; the recording of three hours ago is outside the window.
	if got := ids(all); got != "holed,whole" || all.More || all.Total != 2 {
		t.Fatalf("all = %s more %v total %d", got, all.More, all.Total)
	}
	w := all.Replays[1]
	// Segment 0 was sent twice and counts once: 3 segments, 6 recorder events.
	if w.Segments != 3 || w.RecorderEvents != 6 || !w.Playable || !w.Live || w.ReplayType != "session" || w.Environment != "production" {
		t.Errorf("whole = %+v", w)
	}
	if !w.StartedAt.Equal(t0) || !w.EndedAt.Equal(t0.Add(15*time.Second)) || w.DurationMs != 15000 {
		t.Errorf("whole span = %s .. %s (%d ms)", w.StartedAt, w.EndedAt, w.DurationMs)
	}
	if want := uint64(len(`[{"type":4},{"type":2}]`) + 2*len(`[{"type":3,"n":1}]`)); w.SizeBytes != want {
		t.Errorf("whole size = %d, want %d", w.SizeBytes, want)
	}
	if w.Views != 2 || w.Calls != 3 || w.FailedCalls != 2 || w.Errors != 1 || w.FirstView != "/" || w.FirstPath != "/" {
		t.Errorf("whole session = %+v", w)
	}
	if w.AppID != mine.AppID.String() || w.Release != "web@1.4.2" || w.BrowserName != "Chrome" || w.DeviceType != "desktop" {
		t.Errorf("whole meta = %+v", w)
	}
	h := all.Replays[0]
	// Segment 1 is missing: the recording is listed but cannot be played.
	if h.Segments != 2 || h.Playable || h.ReplayType != "buffer" || h.Environment != "staging" || h.Views != 0 || h.FirstView != "" {
		t.Errorf("holed = %+v", h)
	}

	if got := ids(read(mine.ReadKey, "&env=staging")); got != "holed" {
		t.Errorf("staging = %s", got)
	}
	if got := ids(read(mine.ReadKey, "&app="+mine.AppID.String())); got != "holed,whole" {
		t.Errorf("my app = %s", got)
	}
	if got := read(mine.ReadKey, "&app="+theirs.AppID.String()); len(got.Replays) != 0 {
		t.Errorf("their app = %+v", got)
	}
	if got := read(mine.ReadKey, "&limit=1"); ids(got) != "holed" || !got.More || got.Total != 2 {
		t.Errorf("limit 1 = %s more %v total %d", ids(got), got.More, got.Total)
	}
	// The second page, and one past the end: no recordings, the same total.
	if got := read(mine.ReadKey, "&limit=1&offset=1"); ids(got) != "whole" || got.More || got.Total != 2 {
		t.Errorf("page 2 = %s more %v total %d", ids(got), got.More, got.Total)
	}
	if got := read(mine.ReadKey, "&limit=1&offset=2"); len(got.Replays) != 0 || got.More || got.Total != 2 {
		t.Errorf("past the end = %s more %v total %d", ids(got), got.More, got.Total)
	}
	// The session with an error first; the summary is still filled in.
	if got := read(mine.ReadKey, "&sort=errors"); ids(got) != "whole,holed" || got.Replays[0].Errors != 1 || got.Replays[0].Segments != 3 {
		t.Errorf("by errors = %s %+v", ids(got), got.Replays)
	}
	if got := read(mine.ReadKey, "&sort=errors&limit=1"); ids(got) != "whole" || !got.More {
		t.Errorf("by errors, limit 1 = %s more %v", ids(got), got.More)
	}
	// holed spans 65 seconds, whole 15.
	if got := read(mine.ReadKey, "&sort=duration"); ids(got) != "holed,whole" || got.Replays[0].DurationMs != 65000 {
		t.Errorf("by duration = %s", ids(got))
	}
	// A search keeps the order and the total of what matched.
	if got := read(mine.ReadKey, "&sort=errors&click=pay"); ids(got) != "whole" || got.Total != 1 {
		t.Errorf("by errors, searched = %s total %d", ids(got), got.Total)
	}
	var bad struct{}
	if code := get(mine.ReadKey, "/api/v1/rum/replays?sort=size", &bad); code != http.StatusUnprocessableEntity {
		t.Errorf("unknown sort = %d", code)
	}
	// Search inside the recordings (ADR 0024). Nothing matched means no match field.
	if all.Replays[0].Match != nil || all.Replays[1].Match != nil {
		t.Errorf("a list that was not searched carries matches")
	}
	// By the element or by its text, whatever the case; the first click that matched.
	for _, q := range []string{"&click=%23pay", "&click=PAY+NOW", "&click=button%23pay.btn"} {
		got := read(mine.ReadKey, q)
		if ids(got) != "whole" || got.Replays[0].Match == nil {
			t.Fatalf("%s = %s", q, ids(got))
		}
		if m := got.Replays[0].Match; m.Kind != "click" || !m.At.Equal(t0.Add(7*time.Second)) || m.OffsetMs != 7000 ||
			m.Target != "button#pay.btn.primary" || m.Text != "Pay now" || m.Level != "" {
			t.Errorf("%s match = %+v", q, m)
		}
		// The summary is still the whole recording, not the matching segment.
		if got.Replays[0].Segments != 3 || got.Replays[0].Views != 2 {
			t.Errorf("%s summary = %+v", q, got.Replays[0])
		}
	}
	if got := read(mine.ReadKey, "&console=payment"); ids(got) != "holed,whole" || got.Replays[0].Match.Level != "warn" ||
		got.Replays[0].Match.Kind != "console" || got.Replays[0].Match.Text != "payment form is slow" || got.Replays[0].Match.OffsetMs != 1000 ||
		got.Replays[1].Match.Text != "Payment declined: card_expired" || got.Replays[1].Match.OffsetMs != 13000 {
		t.Errorf("console=payment = %s %+v", ids(got), got.Replays)
	}
	if got := read(mine.ReadKey, "&console=payment&console_level=error"); ids(got) != "whole" || got.Replays[0].Match.Level != "error" {
		t.Errorf("console error = %s", ids(got))
	}
	// A level alone: every recording that printed at it.
	if got := read(mine.ReadKey, "&console_level=warn"); ids(got) != "holed" || got.Replays[0].Match.Text != "payment form is slow" {
		t.Errorf("level warn = %s", ids(got))
	}
	// Both: the click and the line may be in different segments, and the match is the earlier of the two.
	if got := read(mine.ReadKey, "&click=orders&console=declined"); ids(got) != "whole" || got.Replays[0].Match.Kind != "click" ||
		got.Replays[0].Match.Text != "Orders" || got.Replays[0].Match.OffsetMs != 6000 {
		t.Errorf("click and console = %s %+v", ids(got), got.Replays)
	}
	for _, q := range []string{"&click=orders&console=slow", "&click=checkout", "&console=declined&console_level=warn", "&click=pay&env=staging",
		// A LIKE wildcard is text, not a pattern.
		"&click=p%25y", "&console=pay_ent"} {
		if got := read(mine.ReadKey, q); len(got.Replays) != 0 {
			t.Errorf("%s = %s", q, ids(got))
		}
	}
	// The window bounds the search: the click of three hours ago is found in a day, and their project finds its own.
	var dayPay list
	if code := get(mine.ReadKey, "/api/v1/rum/replays?range=24h&click=button%23pay", &dayPay); code != http.StatusOK || ids(dayPay) != "whole,old" {
		t.Errorf("24h click = %d %s", code, ids(dayPay))
	}
	if got := read(theirs.ReadKey, "&click=pay"); ids(got) != "theirs" || got.Replays[0].Match == nil {
		t.Errorf("their click = %s", ids(got))
	}
	// Blank filters are no filters.
	if got := read(mine.ReadKey, "&click=+&console="); ids(got) != "holed,whole" || got.Replays[0].Match != nil {
		t.Errorf("blank search = %s", ids(got))
	}

	var day list
	if code := get(mine.ReadKey, "/api/v1/rum/replays?range=24h", &day); code != http.StatusOK || ids(day) != "holed,whole,old" {
		t.Errorf("24h = %d %s", code, ids(day))
	}
	if got := ids(read(theirs.ReadKey, "")); got != "theirs" {
		t.Errorf("theirs = %s", got)
	}
	for path, want := range map[string]int{
		"/api/v1/rum/replays?range=nope":                                 http.StatusUnprocessableEntity,
		"/api/v1/rum/replays?range=1h&app=x":                             http.StatusUnprocessableEntity,
		"/api/v1/rum/replays?range=1h&click=p":                           http.StatusUnprocessableEntity,
		"/api/v1/rum/replays?range=1h&console=%C3%A9":                    http.StatusUnprocessableEntity,
		"/api/v1/rum/replays?range=1h&console_level=fatal":               http.StatusUnprocessableEntity,
		"/api/v1/rum/replays?range=1h&click=" + strings.Repeat("a", 101): http.StatusUnprocessableEntity,
		"/api/v1/rum/replays/nope":                                       http.StatusUnprocessableEntity,
		"/api/v1/rum/replays/nope/segments":                              http.StatusUnprocessableEntity,
		"/api/v1/rum/replays/" + uuid.NewString():                        http.StatusNotFound,
		// Another project's recording is not found, not forbidden.
		"/api/v1/rum/replays/" + other.String():               http.StatusNotFound,
		"/api/v1/rum/replays/" + other.String() + "/segments": http.StatusNotFound,
	} {
		if code := get(mine.ReadKey, path, nil); code != want {
			t.Errorf("%s = %d, want %d", path, code, want)
		}
	}
	if code := get("", "/api/v1/rum/replays?range=1h", nil); code != http.StatusUnauthorized {
		t.Errorf("no key = %d", code)
	}

	type sessionEvent struct {
		Timestamp  time.Time `json:"timestamp"`
		Type       string    `json:"type"`
		ViewID     string    `json:"view_id"`
		ViewName   string    `json:"view_name"`
		Method     string    `json:"method"`
		URLHost    string    `json:"url_host"`
		URLPath    string    `json:"url_path"`
		StatusCode uint16    `json:"status_code"`
		DurationMs float64   `json:"duration_ms"`
		TraceID    string    `json:"trace_id"`
		ErrorType  string    `json:"error_type"`
		Message    string    `json:"message"`
		Handled    bool      `json:"handled"`
	}
	var detail struct {
		Replay   replay `json:"replay"`
		Segments []struct {
			SegmentID       uint32    `json:"segment_id"`
			StartedAt       time.Time `json:"started_at"`
			Events          uint32    `json:"events"`
			HasFullSnapshot bool      `json:"has_full_snapshot"`
		} `json:"segments"`
		Events       []sessionEvent `json:"events"`
		EventsCapped bool           `json:"events_capped"`
	}
	if code := get(mine.ReadKey, "/api/v1/rum/replays/"+whole.String(), &detail); code != http.StatusOK {
		t.Fatalf("detail = %d", code)
	}
	if detail.Replay.SessionID != whole.String() || detail.Replay.Segments != 3 || detail.Replay.Calls != 3 || !detail.Replay.Playable {
		t.Errorf("detail replay = %+v", detail.Replay)
	}
	if len(detail.Segments) != 3 || detail.Segments[0].SegmentID != 0 || !detail.Segments[0].HasFullSnapshot ||
		detail.Segments[2].SegmentID != 2 || detail.Segments[2].HasFullSnapshot || !detail.Segments[1].StartedAt.Equal(t0.Add(5*time.Second)) {
		t.Errorf("detail segments = %+v", detail.Segments)
	}
	// In time order, without the vital and without the other project's view.
	kinds := ""
	for _, e := range detail.Events {
		kinds += e.Type + " "
	}
	if kinds != "view view resource resource resource error " || detail.EventsCapped {
		t.Fatalf("detail events = %q capped %v", kinds, detail.EventsCapped)
	}
	if e := detail.Events[2]; e.Method != http.MethodPost || e.URLHost != "api.example.com" || e.URLPath != "/v1/charge" || e.StatusCode != http.StatusOK ||
		e.DurationMs != 120.46 || e.TraceID != "0af7651916cd43dd8448eb211c80319c" || e.ViewID != v2.String() || e.ViewName != "/orders/{id}" {
		t.Errorf("call = %+v", e)
	}
	if e := detail.Events[5]; e.ErrorType != "TypeError" || e.Message != "x is undefined" || !e.Handled || !e.Timestamp.Equal(t0.Add(4*time.Second)) {
		t.Errorf("error = %+v", e)
	}

	type page struct {
		Segments []struct {
			SegmentID uint32          `json:"segment_id"`
			Events    json.RawMessage `json:"events"`
		} `json:"segments"`
		Next *uint32 `json:"next"`
	}
	segments := func(key, query string) page {
		t.Helper()
		var p page
		if code := get(key, "/api/v1/rum/replays/"+whole.String()+"/segments"+query, &p); code != http.StatusOK {
			t.Fatalf("segments %s = %d", query, code)
		}
		return p
	}
	body := func(p page) string {
		s := ""
		for _, seg := range p.Segments {
			s += fmt.Sprintf("%d:%s ", seg.SegmentID, seg.Events)
		}
		return s
	}
	// Segment 0 is the copy sent last.
	if p := segments(mine.ReadKey, ""); body(p) != `0:[{"type":4},{"type":2}] 1:[{"type":3,"n":1}] 2:[{"type":3,"n":2}] ` || p.Next != nil {
		t.Errorf("segments = %s next %v", body(p), p.Next)
	}
	if p := segments(mine.ReadKey, "?limit=2"); body(p) != `0:[{"type":4},{"type":2}] 1:[{"type":3,"n":1}] ` || p.Next == nil || *p.Next != 2 {
		t.Errorf("first two = %s next %v", body(p), p.Next)
	}
	if p := segments(mine.ReadKey, "?from=2"); body(p) != `2:[{"type":3,"n":2}] ` || p.Next != nil {
		t.Errorf("from 2 = %s next %v", body(p), p.Next)
	}
	// Past the end of a recording that may still grow: an empty page, not an error.
	if p := segments(mine.ReadKey, "?from=3"); len(p.Segments) != 0 || p.Next != nil {
		t.Errorf("from 3 = %+v", p)
	}

	// A page ends before it passes 4 MiB, and always holds one segment.
	big := uuid.New()
	pad := `[{"type":3,"pad":"` + strings.Repeat("x", 3<<20) + `"}]`
	if err := insert(ctx, []pipeline.RumReplaySegmentRow{segment(big, 0, t0, pad), segment(big, 1, t0.Add(time.Second), pad)}); err != nil {
		t.Fatal(err)
	}
	var heavy page
	if code := get(mine.ReadKey, "/api/v1/rum/replays/"+big.String()+"/segments", &heavy); code != http.StatusOK {
		t.Fatalf("heavy = %d", code)
	}
	if len(heavy.Segments) != 1 || len(heavy.Segments[0].Events) != len(pad) || heavy.Next == nil || *heavy.Next != 1 {
		t.Errorf("heavy = %d segments next %v", len(heavy.Segments), heavy.Next)
	}

	// Payloads in the object store (ADR 0021): the row names the object. One
	// recording can hold both kinds (the backend changed while it ran), and
	// an object that is gone is a hole, not an error.
	mixed := uuid.New()
	object := func(id uint32, payload string, put bool) pipeline.RumReplaySegmentRow {
		row := segment(mixed, id, t0.Add(time.Duration(id)*time.Second), payload)
		row.PayloadKey, row.Payload = replaystore.SegmentKey(row.ProjectID, row.FirstTimestamp, row.SessionID, row.SegmentID), ""
		if put {
			if err := store.Put(ctx, row.PayloadKey, []byte(payload)); err != nil {
				t.Fatal(err)
			}
		}
		return row
	}
	if err := insert(ctx, []pipeline.RumReplaySegmentRow{
		segment(mixed, 0, t0, `[{"type":4},{"type":2}]`),
		object(1, `[{"type":3,"n":1}]`, true),
		object(2, `[{"type":3,"n":2}]`, false),
		object(3, `[{"type":3,"n":3}]`, true),
	}); err != nil {
		t.Fatal(err)
	}
	var stored page
	if code := get(mine.ReadKey, "/api/v1/rum/replays/"+mixed.String()+"/segments", &stored); code != http.StatusOK {
		t.Fatalf("stored = %d", code)
	}
	if body(stored) != `0:[{"type":4},{"type":2}] 1:[{"type":3,"n":1}] 3:[{"type":3,"n":3}] ` || stored.Next != nil {
		t.Errorf("stored = %s next %v", body(stored), stored.Next)
	}
	// The detail reads the metadata only: all four segments, with their sizes.
	var meta struct {
		Segments []struct {
			SegmentID uint32 `json:"segment_id"`
		} `json:"segments"`
	}
	if code := get(mine.ReadKey, "/api/v1/rum/replays/"+mixed.String(), &meta); code != http.StatusOK || len(meta.Segments) != 4 {
		t.Errorf("detail of the stored recording = %d, %d segments", code, len(meta.Segments))
	}
}

// Without a store, a recording whose payloads are in one cannot be played,
// and says so; the ones in ClickHouse still can.
func TestRumReplaysWithoutStore(t *testing.T) {
	ctx, conn, mine, _, get := endpointRequestsEnv(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	inline, kept := uuid.New(), uuid.New()
	row := func(session uuid.UUID) pipeline.RumReplaySegmentRow {
		return pipeline.RumReplaySegmentRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", SessionID: session,
			FirstTimestamp: now.Add(-time.Minute), LastTimestamp: now.Add(-55 * time.Second), EventCount: 2, SizeBytes: 23,
			HasFullSnapshot: true, ReplayType: "session", Payload: `[{"type":4},{"type":2}]`}
	}
	object := row(kept)
	object.PayloadKey, object.Payload = replaystore.SegmentKey(object.ProjectID, object.FirstTimestamp, object.SessionID, 0), ""
	if err := pipeline.ClickHouseInserters(conn).RumReplaySegments(ctx, []pipeline.RumReplaySegmentRow{row(inline), object}); err != nil {
		t.Fatal(err)
	}
	if code := get(mine.ReadKey, "/api/v1/rum/replays/"+inline.String()+"/segments", nil); code != http.StatusOK {
		t.Errorf("inline = %d", code)
	}
	if code := get(mine.ReadKey, "/api/v1/rum/replays/"+kept.String()+"/segments", nil); code != http.StatusServiceUnavailable {
		t.Errorf("kept in a store that is not configured = %d, want 503", code)
	}
}
