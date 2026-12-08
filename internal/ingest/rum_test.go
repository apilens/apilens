package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

const (
	rumTestKey    = "apl_pub_" + "TESTKEYTESTKEYTESTKEYTESTKEYTESTKEYTESTKEY"
	rumTestOrigin = "https://app.example.com"
	rumSession    = "0b9f6a1e-6d0f-4c58-9c5e-3f2a1b7c9d10"
	rumView       = "7d2c1e7a-52f1-4a53-9d1c-1a2b3c4d5e6f"
	chromeUA      = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

// rumVerifier knows the server key of fakeVerifier and one browser key.
type rumVerifier struct {
	paused bool
	limit  int
	envs   []string
	err    error
}

func (v rumVerifier) Verify(ctx context.Context, raw string) (apikeys.Principal, error) {
	if v.err != nil {
		return apikeys.Principal{}, v.err
	}
	if raw != rumTestKey {
		return fakeVerifier{}.Verify(ctx, raw)
	}
	return apikeys.Principal{
		KeyID: testKeyID, ProjectID: testProject, ProjectSlug: "shop", Scopes: []string{apikeys.ScopeRUM},
		AppIDs: []uuid.UUID{testApp}, AllowedOrigins: []string{rumTestOrigin, "https://*.shop.example"},
		ProjectPaused: v.paused, RateLimitPerMinute: v.limit, Environments: v.envs,
	}, nil
}

func newRumEdge(t *testing.T, v Verifier, sink *fakeSink) (*Edge, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(v, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux
}

// postRum sends body the way the browser SDK does: key in the URL, a
// text/plain body, the page's Origin and User-Agent. An empty header value
// removes the header.
func postRum(t *testing.T, h http.Handler, key, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/rum?key="+key, strings.NewReader(body))
	req.RemoteAddr = "203.0.113.9:4711"
	req.Header.Set("Content-Type", "text/plain;charset=UTF-8")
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

func rumBatch(events ...string) string {
	return `{"sdk":"apilens-browser-sdk/0.1.0","environment":"production","release":"web@1.4.2","session_id":"` + rumSession +
		`","sample_rate":0.25,"events":[` + strings.Join(events, ",") + `]}`
}

func rumEventJSON(typ, id, rest string) string {
	s := `{"type":"` + typ + `","id":"` + id + `","timestamp":"2026-10-22T11:59:00.250Z","view_id":"` + rumView +
		`","view_name":"/orders/{id}","view_path":"/orders/42?token=secret#frag"`
	if rest != "" {
		s += "," + rest
	}
	return s + "}"
}

var (
	rumViewEvent     = rumEventJSON("view", "e1", `"navigation_type":"navigate","referrer_host":"https://user:pw@WWW.Google.com/search?q=x"`)
	rumVitalEvent    = rumEventJSON("vital", "v5-1", `"name":"LCP","value":1830.5,"navigation_type":"navigate"`)
	rumResourceEvent = rumEventJSON("resource", "e3", `"method":"get","url_host":"API.example.com","url_path":"/v1/orders/42?email=a@b.c","status_code":200,"duration_ms":84.2,"trace_id":"4BF92F3577B34DA6A3CE929D0E0E4736","span_id":"00f067aa0ba902b7"`)
	rumErrorEvent    = rumEventJSON("error", "e4", `"error_type":"TypeError","message":"x is undefined","stack":"TypeError: x is undefined\n    at cart.js:1:2","handled":false,"attributes":{"component":"cart","n":3}`)
)

func decodeRum(t *testing.T, rec *httptest.ResponseRecorder) RumAccepted {
	t.Helper()
	var out RumAccepted
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("answer %q: %v", rec.Body.String(), err)
	}
	return out
}

func TestRumHappyPath(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postRum(t, h, rumTestKey, rumBatch(rumViewEvent, rumVitalEvent, rumResourceEvent, rumErrorEvent), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if out := decodeRum(t, rec); out.Accepted != 4 || out.Invalid != 0 {
		t.Fatalf("answer = %+v", out)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != rumTestOrigin {
		t.Errorf("Access-Control-Allow-Origin = %q", got)
	}
	if rec.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Error("credentials must not be allowed")
	}
	if !strings.Contains(strings.Join(rec.Header().Values("Vary"), ","), "Origin") {
		t.Errorf("Vary = %v", rec.Header().Values("Vary"))
	}
	if len(sink.rum) != 4 {
		t.Fatalf("stored %d rows", len(sink.rum))
	}
	ts := time.Date(2026, 10, 22, 11, 59, 0, 250e6, time.UTC)
	base := pipeline.RumEventRow{
		ProjectID: testProject, AppID: testApp, Environment: "production", Timestamp: ts,
		SessionID: uuid.MustParse(rumSession), ViewID: uuid.MustParse(rumView),
		ViewName: "/orders/{id}", ViewPath: "/orders/42", Release: "web@1.4.2", SDKName: "apilens-browser-sdk/0.1.0",
		Origin: rumTestOrigin, BrowserName: "Chrome", BrowserVersion: "131", OSName: "macOS", DeviceType: "desktop",
		SamplingWeight: 4,
	}
	view, vital, resource, failure := base, base, base, base
	view.Type, view.EventID, view.NavigationType, view.ReferrerHost = "view", "e1", "navigate", "www.google.com"
	vital.Type, vital.EventID, vital.NavigationType, vital.VitalName, vital.VitalValue = "vital", "v5-1", "navigate", "LCP", 1830.5
	resource.Type, resource.EventID, resource.Method, resource.URLHost, resource.URLPath = "resource", "e3", "GET", "api.example.com", "/v1/orders/42"
	resource.StatusCode, resource.DurationMs = 200, 84.2
	resource.TraceID, resource.SpanID = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
	failure.Type, failure.EventID, failure.ErrorType, failure.Message = "error", "e4", "TypeError", "x is undefined"
	failure.Stack, failure.Attributes = "TypeError: x is undefined\n    at cart.js:1:2", map[string]string{"component": "cart", "n": "3"}
	for i, want := range []pipeline.RumEventRow{view, vital, resource, failure} {
		got := sink.rum[i]
		if got.Timestamp.Equal(want.Timestamp) {
			got.Timestamp = want.Timestamp
		}
		if !equalRumRows(got, want) {
			t.Errorf("row %d\n got %+v\nwant %+v", i, got, want)
		}
	}
	// Nothing of the visitor's address or full user agent is kept.
	stored, _ := json.Marshal(sink.rum)
	for _, leak := range []string{"203.0.113.9", "Mozilla", "secret", "a@b.c", "user:pw"} {
		if strings.Contains(string(stored), leak) {
			t.Errorf("stored rows contain %q", leak)
		}
	}
}

func equalRumRows(a, b pipeline.RumEventRow) bool {
	aj, _ := json.Marshal(a)
	bj, _ := json.Marshal(b)
	return string(aj) == string(bj)
}

func TestRumAcceptsApplicationJSON(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	if rec := postRum(t, h, rumTestKey, rumBatch(rumViewEvent), map[string]string{"Content-Type": "application/json"}); rec.Code != http.StatusOK || len(sink.rum) != 1 {
		t.Fatalf("status %d, %d rows: %s", rec.Code, len(sink.rum), rec.Body.String())
	}
}

func TestRumAuthAndOrigin(t *testing.T) {
	body := rumBatch(rumViewEvent)
	cases := []struct {
		name    string
		v       rumVerifier
		key     string
		headers map[string]string
		status  int
		code    string
	}{
		{"no key", rumVerifier{}, "", nil, 401, "authentication_error"},
		{"unknown key", rumVerifier{}, "apl_pub_nope", nil, 401, "authentication_error"},
		{"server key", rumVerifier{}, testKey, nil, 403, "permission_denied"},
		{"other origin", rumVerifier{}, rumTestKey, map[string]string{"Origin": "https://evil.example"}, 403, CodeOriginNotAllowed},
		{"no origin", rumVerifier{}, rumTestKey, map[string]string{"Origin": ""}, 403, CodeOriginNotAllowed},
		{"apex of a wildcard", rumVerifier{}, rumTestKey, map[string]string{"Origin": "https://shop.example"}, 403, CodeOriginNotAllowed},
		{"paused project", rumVerifier{paused: true}, rumTestKey, nil, 403, CodeProjectPaused},
		{"deleted project", rumVerifier{err: apikeys.ErrProjectDeleted}, rumTestKey, nil, 403, "project_deleted"},
		{"backend down", rumVerifier{err: errors.New("boom")}, rumTestKey, nil, 503, "unavailable"},
		{"other environment", rumVerifier{envs: []string{"staging"}}, rumTestKey, nil, 403, ReasonEnvironmentNotAllowed},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sink := &fakeSink{}
			_, h := newRumEdge(t, c.v, sink)
			rec := postRum(t, h, c.key, body, c.headers)
			var out struct {
				Error string `json:"error"`
			}
			_ = json.Unmarshal(rec.Body.Bytes(), &out)
			if rec.Code != c.status || out.Error != c.code {
				t.Fatalf("got %d %q, want %d %q: %s", rec.Code, out.Error, c.status, c.code, rec.Body.String())
			}
			if len(sink.rum) != 0 {
				t.Errorf("stored %d rows", len(sink.rum))
			}
			if c.code == CodeOriginNotAllowed || c.status == 401 {
				if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
					t.Errorf("Access-Control-Allow-Origin = %q for a refused origin", got)
				}
			}
		})
	}
}

func TestRumWildcardOrigin(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postRum(t, h, rumTestKey, rumBatch(rumViewEvent), map[string]string{"Origin": "https://eu.shop.example"})
	if rec.Code != http.StatusOK || rec.Header().Get("Access-Control-Allow-Origin") != "https://eu.shop.example" {
		t.Fatalf("status %d, allow origin %q", rec.Code, rec.Header().Get("Access-Control-Allow-Origin"))
	}
	if len(sink.rum) != 1 || sink.rum[0].Origin != "https://eu.shop.example" {
		t.Fatalf("rows = %+v", sink.rum)
	}
}

// A browser key is no server key: every other ingest endpoint refuses it,
// in the URL or in a header.
func TestBrowserKeyCannotSendServerTelemetry(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	for _, path := range []string{"/v1/requests", "/v1/logs", "/v1/traces", "/v1/deploys", "/v1/llm-calls"} {
		rec := post(t, h, path+"?key="+rumTestKey, validRequest, map[string]string{"X-API-Key": rumTestKey})
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s: status %d: %s", path, rec.Code, rec.Body.String())
		}
	}
	if len(sink.requests) != 0 {
		t.Errorf("stored %d requests", len(sink.requests))
	}
}

func TestRumBodyLimits(t *testing.T) {
	_, h := newRumEdge(t, rumVerifier{}, &fakeSink{})
	expect := func(name string, rec *httptest.ResponseRecorder, status int, code string) {
		t.Helper()
		var out struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		if rec.Code != status || out.Error != code {
			t.Errorf("%s: got %d %q, want %d %q", name, rec.Code, out.Error, status, code)
		}
		// The origin was allowed, so the page can read why it failed.
		if rec.Header().Get("Access-Control-Allow-Origin") != rumTestOrigin {
			t.Errorf("%s: no Access-Control-Allow-Origin on the error", name)
		}
	}
	expect("not JSON", postRum(t, h, rumTestKey, "nope", nil), 400, "invalid_body")
	expect("session", postRum(t, h, rumTestKey, `{"session_id":"abc","events":[]}`, nil), 422, "validation_error")
	expect("media type", postRum(t, h, rumTestKey, rumBatch(rumViewEvent), map[string]string{"Content-Type": "application/x-www-form-urlencoded"}), 415, "unsupported_media_type")
	expect("compressed", postRum(t, h, rumTestKey, rumBatch(rumViewEvent), map[string]string{"Content-Encoding": "gzip"}), 415, "unsupported_encoding")

	many := make([]string, maxRumEvents+1)
	for i := range many {
		many[i] = rumViewEvent
	}
	expect("too many events", postRum(t, h, rumTestKey, rumBatch(many...), nil), 422, "validation_error")

	big := rumEventJSON("error", "e9", `"message":"`+strings.Repeat("x", maxRumBodyBytes)+`"`)
	expect("too large", postRum(t, h, rumTestKey, rumBatch(big), nil), 413, "payload_too_large")
}

func TestRumPartialAccept(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	bad := []struct{ event, reason string }{
		{rumEventJSON("click", "b1", ""), "events[1].type must be one of view, vital, resource, error"},
		{rumEventJSON("view", "", ""), "events[2].id must be 1 to 64 characters"},
		{rumEventJSON("view", strings.Repeat("x", 65), ""), "events[3].id must be 1 to 64 characters"},
		{`{"type":"view","id":"b4","timestamp":"2026-10-22T11:59:00Z","view_id":"nope"}`, "events[4].view_id must be a UUID"},
		{`{"type":"view","id":"b5","view_id":"` + rumView + `"}`, "events[5].timestamp is missing or out of range"},
		{`{"type":"view","id":"b6","timestamp":"2027-01-01T00:00:00Z","view_id":"` + rumView + `"}`, "events[6].timestamp is missing or out of range"},
		{rumEventJSON("vital", "b7", `"name":"FID","value":10`), "events[7].name must be one of LCP, INP, CLS, FCP, TTFB"},
		{rumEventJSON("vital", "b8", `"name":"LCP"`), "events[8].value must be a number that is not negative"},
		{rumEventJSON("vital", "b9", `"name":"LCP","value":-1`), "events[9].value must be a number that is not negative"},
		{rumEventJSON("vital", "b10", `"name":"LCP","value":60001`), "events[10].value 60001 is not a plausible LCP"},
		{rumEventJSON("vital", "b11", `"name":"CLS","value":101`), "events[11].value 101 is not a plausible CLS"},
		{rumEventJSON("resource", "b12", `"url_path":"/x"`), "events[12].method is required"},
		{rumEventJSON("resource", "b13", `"method":"GET","trace_id":"xyz"`), "events[13]: trace_id and span_id must be W3C hex ids or absent"},
		{rumEventJSON("error", "b14", `"stack":"at x"`), "events[14]: message or error_type is required"},
		{`"not an object"`, ""},
	}
	events := []string{rumViewEvent}
	for _, b := range bad {
		events = append(events, b.event)
	}
	events = append(events, rumEventJSON("vital", "ok-cls", `"name":"CLS","value":0`), rumEventJSON("resource", "ok-res", `"method":"POST","status_code":0`))
	rec := postRum(t, h, rumTestKey, rumBatch(events...), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	out := decodeRum(t, rec)
	if out.Accepted != 3 || out.Invalid != len(bad) || len(sink.rum) != 3 {
		t.Fatalf("accepted %d, invalid %d, stored %d; want 3, %d, 3", out.Accepted, out.Invalid, len(sink.rum), len(bad))
	}
	for i, b := range bad {
		if b.reason == "" {
			continue
		}
		if out.Errors[i].Index != i+1 || out.Errors[i].Reason != b.reason {
			t.Errorf("error %d = %+v, want index %d %q", i, out.Errors[i], i+1, b.reason)
		}
	}
	if cls := sink.rum[1]; cls.VitalName != "CLS" || cls.VitalValue != 0 {
		t.Errorf("CLS row = %+v", cls)
	}
	if res := sink.rum[2]; res.StatusCode != 0 || res.TraceID != "" || res.Method != http.MethodPost {
		t.Errorf("resource row = %+v", res)
	}
}

func TestRumAllInvalidIsStill200(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postRum(t, h, rumTestKey, rumBatch(rumEventJSON("click", "b1", "")), nil)
	if out := decodeRum(t, rec); rec.Code != http.StatusOK || out.Accepted != 0 || out.Invalid != 1 || len(sink.rum) != 0 {
		t.Fatalf("status %d, answer %+v", rec.Code, out)
	}
	if rec := postRum(t, h, rumTestKey, rumBatch(), nil); rec.Code != http.StatusOK {
		t.Fatalf("empty batch: status %d", rec.Code)
	}
}

func TestRumCapsLongFields(t *testing.T) {
	sink := &fakeSink{}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	attrs := make([]string, 0, 40)
	for i := range 40 {
		attrs = append(attrs, `"k`+string(rune('a'+i%26))+string(rune('a'+i/26))+`":"v"`)
	}
	ev := rumEventJSON("error", "e1", `"message":"`+strings.Repeat("m", 5000)+`","stack":"`+strings.Repeat("s", 40000)+`","handled":true,"attributes":{`+strings.Join(attrs, ",")+`}`)
	if rec := postRum(t, h, rumTestKey, rumBatch(ev), nil); rec.Code != http.StatusOK || len(sink.rum) != 1 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	row := sink.rum[0]
	if len(row.Message) != maxRumMessageChars || len(row.Stack) != maxRumStackChars || len(row.Attributes) != maxRumAttributes || !row.Handled {
		t.Errorf("message %d, stack %d, attributes %d, handled %v", len(row.Message), len(row.Stack), len(row.Attributes), row.Handled)
	}
}

func TestRumQuotaAndKeyRateLimit(t *testing.T) {
	sink := &fakeSink{}
	q := &fakeQuota{decision: QuotaDecision{Allowed: true}}
	e, h := newRumEdge(t, rumVerifier{limit: 120}, sink)
	e.WithQuota(q)
	body := rumBatch(rumViewEvent, rumVitalEvent, rumEventJSON("click", "b", ""))
	if rec := postRum(t, h, rumTestKey, body, nil); rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if len(q.charges) != 1 || q.charges[0].Records != 2 || q.charges[0].Bytes != int64(len(body)) || q.charges[0].KeyRecordsPerMinute != 120 {
		t.Fatalf("charges = %+v", q.charges)
	}
	q.decision = QuotaDecision{Allowed: false, RetryAfter: 30 * time.Second}
	rec := postRum(t, h, rumTestKey, body, nil)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" || len(sink.rum) != 2 {
		t.Fatalf("status %d, Retry-After %q, %d rows", rec.Code, rec.Header().Get("Retry-After"), len(sink.rum))
	}
}

func TestRumStorageFailureIsRetryable(t *testing.T) {
	sink := &fakeSink{errs: map[string]error{"rum": pipeline.ErrOverloaded}}
	_, h := newRumEdge(t, rumVerifier{}, sink)
	rec := postRum(t, h, rumTestKey, rumBatch(rumViewEvent), nil)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("status %d, Retry-After %q", rec.Code, rec.Header().Get("Retry-After"))
	}
}

func TestRumDropsAreBounded(t *testing.T) {
	store := &memSDKDrops{}
	e, h := newRumEdge(t, rumVerifier{}, &fakeSink{})
	e.WithStats(store)
	body := `{"session_id":"` + rumSession + `","dropped":{"queue_full":3,"send_failed":12,"made_up_by_an_attacker":5,"another one":2,` +
		`"event_too_large":99999999,"before_send":0,"rate_limited":-4,"invalid":"x"},"events":[` + rumViewEvent + `]}`
	if rec := postRum(t, h, rumTestKey, body, nil); rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	got := store.hours[testApp.String()+"|"+fixedNow.Format(sdkDropHourFormat)]
	want := map[SDKDropKey]int64{
		{signalRum, "queue_full"}: 3, {signalRum, "send_failed"}: 12, {signalRum, "other"}: 7, {signalRum, "event_too_large"}: maxRumDropCount,
	}
	if len(got) != len(want) {
		t.Fatalf("drops = %v, want %v", got, want)
	}
	for k, n := range want {
		if got[k] != n {
			t.Errorf("%v = %d, want %d", k, got[k], n)
		}
	}
}

func TestRumPreflight(t *testing.T) {
	_, h := newRumEdge(t, rumVerifier{}, &fakeSink{})
	req := httptest.NewRequest(http.MethodOptions, "/v1/rum?key="+rumTestKey, nil)
	req.Header.Set("Origin", rumTestOrigin)
	req.Header.Set("Access-Control-Request-Method", "POST")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	hd := rec.Header()
	if rec.Code != http.StatusNoContent || hd.Get("Access-Control-Allow-Origin") != rumTestOrigin ||
		hd.Get("Access-Control-Allow-Methods") != "POST" || hd.Get("Access-Control-Allow-Headers") != "Content-Type" ||
		hd.Get("Access-Control-Max-Age") == "" || hd.Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("status %d, headers %v", rec.Code, hd)
	}
}

func TestReduceUserAgent(t *testing.T) {
	cases := []struct{ ua, browser, version, os, device string }{
		{chromeUA, "Chrome", "131", "macOS", "desktop"},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86", "Edge", "131", "Windows", "desktop"},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox", "133", "Windows", "desktop"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "Safari", "18", "macOS", "desktop"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "Safari", "18", "iOS", "mobile"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1", "Chrome", "131", "iOS", "mobile"},
		{"Mozilla/5.0 (iPad; CPU OS 17_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.7 Mobile/15E148 Safari/604.1", "Safari", "17", "iOS", "tablet"},
		{"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", "Chrome", "131", "Android", "mobile"},
		{"Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome", "131", "Android", "tablet"},
		{"Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36", "Samsung Internet", "27", "Android", "mobile"},
		{"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/116.0.0.0", "Opera", "116", "Linux", "desktop"},
		{"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome", "131", "ChromeOS", "desktop"},
		{"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Other", "", "Other", "bot"},
		{"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36", "Chrome", "131", "Linux", "bot"},
		{"curl/8.7.1", "Other", "", "Other", "desktop"},
		{"", "Other", "", "Other", "other"},
	}
	for _, c := range cases {
		b, v, o, d := reduceUserAgent(c.ua)
		if b != c.browser || v != c.version || o != c.os || d != c.device {
			t.Errorf("%q\n got %s %s / %s / %s\nwant %s %s / %s / %s", c.ua, b, v, o, d, c.browser, c.version, c.os, c.device)
		}
	}
}

func TestRumURLReduction(t *testing.T) {
	for in, want := range map[string]string{
		"/orders/42?token=x": "/orders/42", "/a#frag": "/a", " /b ": "/b", "": "",
	} {
		if got := pathOnly(in); got != want {
			t.Errorf("pathOnly(%q) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[string]string{
		"API.Example.com": "api.example.com", "https://user:pw@example.com:8443/x?y#z": "example.com:8443",
		"example.com/path": "example.com", "": "",
	} {
		if got := hostOnly(in); got != want {
			t.Errorf("hostOnly(%q) = %q, want %q", in, got, want)
		}
	}
}
