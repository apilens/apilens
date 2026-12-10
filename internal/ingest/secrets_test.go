package ingest

import (
	"net/http"
	"strings"
	"testing"
)

// The SDK log receiver (/v1/logs) redacts emails and keys in log bodies,
// whatever the privacy policy.
func TestSDKLogsRedactSecrets(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"logs":[
		{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"error","logger_name":"app",
		 "message":"charge failed for jane@example.com with sk-proj-abcdefghijklmnop1234",
		 "payload":"Traceback: key=\nsk-proj-abcdefghijklmnop1234"}]}`
	rec := post(t, h, "/v1/logs", body, nil)
	if rec.Code != http.StatusOK || len(sink.logs) != 1 {
		t.Fatalf("code %d %s, logs %d", rec.Code, rec.Body, len(sink.logs))
	}
	l := sink.logs[0]
	for _, s := range []string{l.Message, l.Payload} {
		if strings.Contains(s, "jane@example.com") || strings.Contains(s, "sk-proj-") {
			t.Errorf("not redacted: %q", s)
		}
	}
}

func TestRedactSecrets(t *testing.T) {
	for in, want := range map[string]string{
		"no secrets here":                         "no secrets here",
		"mail jane@example.com now":               "mail [redacted] now",
		`done\nsk-proj-abcdefghijklmnop1234 tail`: `done\n[redacted] tail`,
		"ghp_" + strings.Repeat("a", 24):          "[redacted]",
	} {
		if got := redactSecrets(in); got != want {
			t.Errorf("redactSecrets(%q) = %q, want %q", in, got, want)
		}
	}
}
