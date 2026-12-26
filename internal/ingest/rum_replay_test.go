package ingest

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/features/replayscrub"
	"github.com/apilens/apilens/internal/features/replaystore"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

const replayEvents = `[{"type":4,"data":{"href":"https://app.example.com/orders/42","width":1280,"height":720},"timestamp":1792670340000},` +
	`{"type":2,"data":{"node":{"type":0,"childNodes":[],"id":1}},"timestamp":1792670340010}]`

func gzipBytes(t *testing.T, b []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(b); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// replayHeader is a valid header line; over replaces fields (a nil value
// removes one).
func replayHeader(t *testing.T, over map[string]any) string {
	t.Helper()
	h := map[string]any{
		"session_id": rumSession, "segment_id": 3, "replay_type": "buffer", "encoding": "gzip",
		"started_at": "2026-10-22T11:59:00.000Z", "ended_at": "2026-10-22T11:59:05.000Z", "events": 2,
		"full_snapshot": true, "sdk": "apilens-browser-sdk/0.2.0", "environment": "production", "release": "web@1.4.2",
	}
	for k, v := range over {
		if v == nil {
			delete(h, k)
		} else {
			h[k] = v
		}
	}
	b, err := json.Marshal(h)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// postReplay sends a segment the way the browser SDK does: key in the URL, a
// text/plain body, the page's Origin and User-Agent.
func postReplay(t *testing.T, h http.Handler, key string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/rum/replay?key="+key, bytes.NewReader(body))
	req.RemoteAddr = "203.0.113.9:4711"
	req.Header.Set("Content-Type", "text/plain")
	req.Header.Set("Origin", rumTestOrigin)
	req.Header.Set("User-Agent", chromeUA)
	for k, v := range headers {
		if v == "" {
			req.Header.Del(k)
		} else {
			req.Header.Set(k, v)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func replayBody(header string, payload []byte) []byte {
	return append([]byte(header+"\n"), payload...)
}

func expectReplayError(t *testing.T, name string, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	var out struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if rec.Code != status || out.Error != code {
		t.Errorf("%s: got %d %q (%s), want %d %q", name, rec.Code, out.Error, rec.Body.String(), status, code)
	}
}

func TestRumReplayStoresSegment(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents))), nil)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"accepted":1}` {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != rumTestOrigin {
		t.Errorf("Access-Control-Allow-Origin = %q", got)
	}
	if len(sink.replays) != 1 {
		t.Fatalf("%d segments stored", len(sink.replays))
	}
	want := pipeline.RumReplaySegmentRow{
		ProjectID: testProject, AppID: testApp, Environment: "production", SessionID: uuid.MustParse(rumSession), SegmentID: 3,
		FirstTimestamp: time.Date(2026, 10, 22, 11, 59, 0, 0, time.UTC), LastTimestamp: time.Date(2026, 10, 22, 11, 59, 5, 0, time.UTC),
		EventCount: 2, SizeBytes: uint64(len(replayEvents)), HasFullSnapshot: true, ReplayType: "buffer",
		Payload: replayEvents, Release: "web@1.4.2", SDKName: "apilens-browser-sdk/0.2.0", Origin: rumTestOrigin,
		BrowserName: "Chrome", BrowserVersion: "131", OSName: "macOS", DeviceType: "desktop",
	}
	got := sink.replays[0]
	got.FirstTimestamp, got.LastTimestamp = got.FirstTimestamp.UTC(), got.LastTimestamp.UTC()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("row = %+v\nwant  %+v", got, want)
	}
}

// A browser without CompressionStream sends the events as they are.
func TestRumReplayAcceptsIdentity(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, map[string]any{"encoding": "identity", "replay_type": "session", "full_snapshot": nil}), []byte(replayEvents)), nil)
	if rec.Code != http.StatusOK || len(sink.replays) != 1 {
		t.Fatalf("status %d, %d segments: %s", rec.Code, len(sink.replays), rec.Body.String())
	}
	if r := sink.replays[0]; r.Payload != replayEvents || r.ReplayType != "session" || r.HasFullSnapshot {
		t.Errorf("row = %+v", r)
	}
}

func TestRumReplayAuthAndOrigin(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	body := replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents)))
	expectReplayError(t, "no key", postReplay(t, h, "", body, nil), 401, "authentication_error")
	expectReplayError(t, "server key", postReplay(t, h, testKey, body, nil), 403, "permission_denied")
	expectReplayError(t, "other origin", postReplay(t, h, rumTestKey, body, map[string]string{"Origin": "https://evil.example"}), 403, CodeOriginNotAllowed)
	_, paused := newRumEdge(t, rumVerifier{paused: true}, sink)
	expectReplayError(t, "paused", postReplay(t, paused, rumTestKey, body, nil), 403, CodeProjectPaused)
	if len(sink.replays) != 0 {
		t.Fatalf("%d segments stored by refused requests", len(sink.replays))
	}

	req := httptest.NewRequest(http.MethodOptions, "/v1/rum/replay", nil)
	req.Header.Set("Origin", rumTestOrigin)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != rumTestOrigin {
		t.Errorf("preflight: %d, allow origin %q", rec.Code, rec.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestRumReplayRejectsBadSegments(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	packed := gzipBytes(t, []byte(replayEvents))
	post := func(header string, payload []byte) *httptest.ResponseRecorder {
		return postReplay(t, h, rumTestKey, replayBody(header, payload), nil)
	}
	with := func(k string, v any) string { return replayHeader(t, map[string]any{k: v}) }

	expectReplayError(t, "no header line", postReplay(t, h, rumTestKey, []byte(`{"session_id":"x"}`), nil), 400, "invalid_body")
	expectReplayError(t, "header not JSON", post("nope", packed), 400, "invalid_body")
	expectReplayError(t, "header too long", post(strings.Repeat("x", maxReplayHeaderBytes+1), packed), 400, "invalid_body")
	expectReplayError(t, "session", post(with("session_id", "abc"), packed), 422, "validation_error")
	expectReplayError(t, "negative segment", post(with("segment_id", -1), packed), 422, "validation_error")
	expectReplayError(t, "segment past the cap", post(with("segment_id", maxReplaySegments), packed), 422, "validation_error")
	expectReplayError(t, "replay type", post(with("replay_type", "video"), packed), 422, "validation_error")
	expectReplayError(t, "encoding", post(with("encoding", "br"), packed), 422, "validation_error")
	expectReplayError(t, "no events", post(with("events", 0), packed), 422, "validation_error")
	expectReplayError(t, "no start", post(with("started_at", nil), packed), 422, "validation_error")
	expectReplayError(t, "future", post(with("ended_at", "2027-01-01T00:00:00Z"), packed), 422, "validation_error")
	expectReplayError(t, "ends before it starts", post(with("ended_at", "2026-10-22T11:58:00Z"), packed), 422, "validation_error")
	expectReplayError(t, "not gzip", post(replayHeader(t, nil), []byte(replayEvents)), 400, "invalid_body")
	expectReplayError(t, "truncated gzip", post(replayHeader(t, nil), packed[:len(packed)-6]), 400, "invalid_body")
	expectReplayError(t, "an object", post(replayHeader(t, nil), gzipBytes(t, []byte(`{"type":2}`))), 422, "validation_error")
	expectReplayError(t, "broken array", post(replayHeader(t, nil), gzipBytes(t, []byte(`[{"type":2}`))), 422, "validation_error")
	expectReplayError(t, "empty payload", post(with("encoding", "identity"), nil), 422, "validation_error")
	expectReplayError(t, "media type", postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), packed), map[string]string{"Content-Type": "application/json"}), 415, "unsupported_media_type")
	expectReplayError(t, "content encoding", postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), packed), map[string]string{"Content-Encoding": "gzip"}), 415, "unsupported_encoding")
	if len(sink.replays) != 0 {
		t.Fatalf("%d segments stored by invalid requests", len(sink.replays))
	}
}

// The request is capped at 4 MiB and the events at 20 MiB uncompressed: a
// small compressed body that inflates past the cap is refused without being
// inflated whole.
func TestRumReplaySizeLimits(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	identity := replayHeader(t, map[string]any{"encoding": "identity"})
	big := []byte(`["` + strings.Repeat("x", maxReplayBodyBytes) + `"]`)
	expectReplayError(t, "request too large", postReplay(t, h, rumTestKey, replayBody(identity, big), nil), 413, "payload_too_large")

	bomb := gzipBytes(t, []byte(`["`+strings.Repeat("x", maxReplayPayloadBytes)+`"]`))
	if len(bomb) > maxReplayBodyBytes/10 {
		t.Fatalf("the compressed bomb is %d bytes: not small", len(bomb))
	}
	expectReplayError(t, "inflates past the cap", postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), bomb), nil), 413, "payload_too_large")

	// Just under the cap is stored.
	fits := []byte(`["` + strings.Repeat("x", maxReplayPayloadBytes-4) + `"]`)
	if rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, fits)), nil); rec.Code != http.StatusOK {
		t.Fatalf("a segment of exactly the cap: %d %s", rec.Code, rec.Body.String())
	}
	if len(sink.replays) != 1 || sink.replays[0].SizeBytes != maxReplayPayloadBytes {
		t.Fatalf("stored %d segments", len(sink.replays))
	}
}

// A segment is one record against the key's rate limit and its uncompressed
// size against the project's volume.
func TestRumReplayQuota(t *testing.T) {
	sink := &fakeSink{}
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	e, h := newRumEdge(t, rumVerifier{limit: 120}, sink)
	e.WithQuota(q)
	body := replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents)))
	if rec := postReplay(t, h, rumTestKey, body, nil); rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if len(q.charges) != 1 || q.charges[0].Records != 1 || q.charges[0].Bytes != int64(len(replayEvents)) || q.charges[0].KeyRecordsPerMinute != 120 {
		t.Fatalf("charges = %+v", q.charges)
	}
	q.decision = QuotaDecision{Allowed: false, RetryAfter: 30 * time.Second}
	rec := postReplay(t, h, rumTestKey, body, nil)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" || len(sink.replays) != 1 {
		t.Fatalf("status %d, Retry-After %q, %d segments", rec.Code, rec.Header().Get("Retry-After"), len(sink.replays))
	}
}

func TestRumReplayStorageFailureIsRetryable(t *testing.T) {
	sink := &fakeSink{errs: map[string]error{"replay": pipeline.ErrOverloaded}}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents))), nil)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("status %d, Retry-After %q", rec.Code, rec.Header().Get("Retry-After"))
	}
}

// With an object store the events go there and the row keeps only the key
// (ADR 0021).
func TestRumReplayObjectStore(t *testing.T) {
	sink, store := &fakeSink{}, replaystore.NewMemory()
	e, h := newRumEdge(t, rumVerifier{}, sink)
	e.WithReplayStore(store)
	rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents))), nil)
	if rec.Code != http.StatusOK || len(sink.replays) != 1 {
		t.Fatalf("status %d, %d segments: %s", rec.Code, len(sink.replays), rec.Body.String())
	}
	row := sink.replays[0]
	wantKey := testProject.String() + "/2026-10-22/" + rumSession + "/000003.json.zst"
	if row.Payload != "" || row.PayloadKey != wantKey || row.SizeBytes != uint64(len(replayEvents)) {
		t.Errorf("row payload %q, key %q (want %q), size %d", row.Payload, row.PayloadKey, wantKey, row.SizeBytes)
	}
	got, err := store.Get(t.Context(), row.PayloadKey)
	if err != nil || string(got) != replayEvents {
		t.Errorf("object = %q, %v", got, err)
	}

	// The store is down: nothing is written to ClickHouse, and the SDK is
	// told to send the segment again.
	store.PutErr = errors.New("connection refused")
	rec = postReplay(t, h, rumTestKey, replayBody(replayHeader(t, map[string]any{"segment_id": 4}), gzipBytes(t, []byte(replayEvents))), nil)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" || len(sink.replays) != 1 {
		t.Errorf("store down: status %d, Retry-After %q, %d segments", rec.Code, rec.Header().Get("Retry-After"), len(sink.replays))
	}
}

// Secrets inside the strings of a segment are replaced before it is stored,
// in the row and in the object store alike (ADR 0023). Without a scrubber the
// segment is stored as sent.
func TestRumReplayScrubsSecrets(t *testing.T) {
	card := "4111 1111 " + "1111 1111"
	token := "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0" + "." + "dozjgNryP4J3jVmNHl0w5N"
	events := `[{"type":3,"data":{"source":5,"text":"` + card + `","id":7},"timestamp":1792670340000},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"log","message":"session ` + token + ` cust_00012345"}},"timestamp":1792670340020}]`
	want := `[{"type":3,"data":{"source":5,"text":"` + strings.Repeat("*", len(card)) + `","id":7},"timestamp":1792670340000},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"log","message":"session ` + strings.Repeat("*", len(token)) + ` *************"}},"timestamp":1792670340020}]`
	scrubber, err := replayscrub.New([]string{`cust_[0-9]{8}`})
	if err != nil {
		t.Fatal(err)
	}
	body := replayBody(replayHeader(t, nil), gzipBytes(t, []byte(events)))

	sink := &fakeSink{}
	e, h := newRumEdge(t, rumVerifier{}, sink)
	if rec := postReplay(t, h, rumTestKey, body, nil); rec.Code != http.StatusOK || sink.replays[0].Payload != events {
		t.Fatalf("no scrubber: status %d, payload %s", rec.Code, sink.replays[0].Payload)
	}

	e.WithReplayScrubber(scrubber)
	if rec := postReplay(t, h, rumTestKey, body, nil); rec.Code != http.StatusOK || len(sink.replays) != 2 {
		t.Fatalf("status %d, %d segments: %s", rec.Code, len(sink.replays), rec.Body.String())
	}
	if row := sink.replays[1]; row.Payload != want || row.SizeBytes != uint64(len(events)) {
		t.Errorf("row payload %s\nwant %s (size %d)", row.Payload, want, row.SizeBytes)
	}
	for rule, n := range map[string]float64{replayscrub.RuleCard: 1, replayscrub.RuleJWT: 1, replayscrub.RuleCustom: 1, replayscrub.RuleBearer: 0, replayscrub.RuleAWSKey: 0} {
		if got := testutil.ToFloat64(e.replayScrubbed.WithLabelValues(rule)); got != n {
			t.Errorf("scrubbed{rule=%s} = %v, want %v", rule, got, n)
		}
	}

	store := replaystore.NewMemory()
	e.WithReplayStore(store)
	if rec := postReplay(t, h, rumTestKey, body, nil); rec.Code != http.StatusOK || len(sink.replays) != 3 {
		t.Fatalf("object store: status %d: %s", rec.Code, rec.Body.String())
	}
	if got, err := store.Get(t.Context(), sink.replays[2].PayloadKey); err != nil || string(got) != want {
		t.Errorf("object = %s, %v", got, err)
	}
}

// The clicks and console lines of a segment are copied into its row for
// search, after the scrubber ran (ADR 0024).
func TestRumReplayIndexesClicksAndConsole(t *testing.T) {
	card := "4111 1111 " + "1111 1111"
	events := `[{"type":2,"data":{"node":{"type":0,"childNodes":[],"id":1}},"timestamp":1792670340010},` +
		`{"type":5,"data":{"tag":"apilens.click","payload":{"selector":"button#pay","text":"Pay now"}},"timestamp":1792670341000},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"error","message":"declined ` + card + `"}},"timestamp":1792670342000}]`
	scrubber, err := replayscrub.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	sink := &fakeSink{}
	e, h := newRumEdge(t, rumVerifier{}, sink)
	e.WithReplayScrubber(scrubber).WithReplayStore(replaystore.NewMemory())
	if rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, []byte(events))), nil); rec.Code != http.StatusOK || len(sink.replays) != 1 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	row := sink.replays[0]
	wantClicks := []pipeline.RumReplayClick{{At: time.UnixMilli(1792670341000).UTC(), Target: "button#pay", Text: "Pay now"}}
	wantLines := []pipeline.RumReplayConsoleLine{{At: time.UnixMilli(1792670342000).UTC(), Level: "error", Message: "declined " + strings.Repeat("*", len(card))}}
	// The events went to the object store; the search columns stay in the row.
	if row.Payload != "" || !reflect.DeepEqual(row.Clicks, wantClicks) || !reflect.DeepEqual(row.Console, wantLines) {
		t.Errorf("clicks %+v, console %+v, payload %q", row.Clicks, row.Console, row.Payload)
	}
}

// A key pinned to other environments cannot record into this one.
func TestRumReplayEnvironmentPin(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{envs: []string{"staging"}}, sink)
	rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents))), nil)
	expectReplayError(t, "pinned", rec, 403, ReasonEnvironmentNotAllowed)
	if len(sink.replays) != 0 {
		t.Fatalf("%d segments stored", len(sink.replays))
	}
}

// A segment older than a day is refused like an old browser event.
func TestRumReplayRefusesOldSegments(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	packed := gzipBytes(t, []byte(replayEvents))
	span := func(start time.Time) string {
		return replayHeader(t, map[string]any{"started_at": start.Format(time.RFC3339), "ended_at": start.Add(5 * time.Second).Format(time.RFC3339)})
	}
	expectReplayError(t, "three days old", postReplay(t, h, rumTestKey, replayBody(span(fixedNow.Add(-72*time.Hour)), packed), nil), 422, "validation_error")
	if len(sink.replays) != 0 {
		t.Fatalf("stored %d segments", len(sink.replays))
	}
	if rec := postReplay(t, h, rumTestKey, replayBody(span(fixedNow.Add(-time.Hour)), packed), nil); rec.Code != http.StatusOK || len(sink.replays) != 1 {
		t.Fatalf("an hour old: status %d: %s", rec.Code, rec.Body.String())
	}
}

// Admission comes before the payload is inflated: a project over its quota
// costs the edge no inflation, so a broken payload gets the quota answer.
func TestRumReplayQuotaBeforeInflate(t *testing.T) {
	sink := &fakeSink{}
	q := &fakeQuota{decision: QuotaDecision{Allowed: false, RetryAfter: 30 * time.Second}}
	e, h := newRumEdge(t, rumVerifier{}, sink)
	e.WithQuota(q)
	rec := postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), gzipBytes(t, []byte(replayEvents))), nil)
	expectReplayError(t, "over quota", rec, 429, "quota_exceeded")
	if len(q.charges) != 1 || q.charges[0].Records != 1 {
		t.Fatalf("charges = %+v", q.charges)
	}
}

// A body is charged only once it looks like the gzip it claims to be and its
// trailer declares no more than deflate can produce from it: a few forged
// bytes must not spend a project's daily byte quota.
func TestRumReplayForgedTrailerIsNotCharged(t *testing.T) {
	forged := append([]byte("not gzip at all, only a large trailer"), 0x00, 0x00, 0x40, 0x01)
	ratio := gzipBytes(t, []byte(replayEvents))
	binary.LittleEndian.PutUint32(ratio[len(ratio)-4:], uint32(len(ratio)*maxDeflateRatio+1))
	for name, packed := range map[string][]byte{"not gzip": forged, "beyond the deflate ratio": ratio} {
		sink := &fakeSink{}
		q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
		e, h := newRumEdge(t, rumVerifier{}, sink)
		e.WithQuota(q)
		expectReplayError(t, name, postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), packed), nil), 400, "invalid_body")
		if len(q.charges) != 0 {
			t.Errorf("%s: charged %+v", name, q.charges)
		}
	}
}

// The charge is the size the gzip trailer declares; a payload that inflates
// to another size (here two gzip members, the trailer naming only the
// second) is refused, so a client cannot understate it.
func TestRumReplayDeclaredSizeMustMatch(t *testing.T) {
	sink := &fakeSink{}
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	e, h := newRumEdge(t, rumVerifier{}, sink)
	e.WithQuota(q)
	half := len(replayEvents) / 2
	packed := append(gzipBytes(t, []byte(replayEvents[:half])), gzipBytes(t, []byte(replayEvents[half:]))...)
	expectReplayError(t, "two members", postReplay(t, h, rumTestKey, replayBody(replayHeader(t, nil), packed), nil), 400, "invalid_body")
	if len(sink.replays) != 0 {
		t.Fatalf("stored %d segments", len(sink.replays))
	}
}
