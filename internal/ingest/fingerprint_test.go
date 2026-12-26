package ingest

import (
	"net/http"
	"testing"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

func exceptionRecord(message, payload string) string {
	return `{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"error","logger_name":"apilens.exception",` +
		`"message":` + jsonString(message) + `,"payload":` + jsonString(payload) + `}`
}

func jsonString(s string) string {
	b := []byte{'"'}
	for _, r := range s {
		switch r {
		case '"':
			b = append(b, '\\', '"')
		case '\n':
			b = append(b, '\\', 'n')
		case '\\':
			b = append(b, '\\', '\\')
		default:
			b = append(b, string(r)...)
		}
	}
	return string(append(b, '"'))
}

func submitExceptions(t *testing.T, records ...string) []string {
	t.Helper()
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"logs":[`
	for i, r := range records {
		if i > 0 {
			body += ","
		}
		body += r
	}
	rec := post(t, h, "/v1/logs", body+"]}", nil)
	if rec.Code != http.StatusOK || len(sink.logs) != len(records) {
		t.Fatalf("code %d %s, logs %d", rec.Code, rec.Body, len(sink.logs))
	}
	out := make([]string, len(sink.logs))
	for i, l := range sink.logs {
		if l.FingerprintVersion != fingerprint.Version {
			t.Fatalf("log %d fingerprint version = %d", i, l.FingerprintVersion)
		}
		out[i] = l.Fingerprint
	}
	return out
}

func TestExceptionsDifferingOnlyInIdsShareAFingerprint(t *testing.T) {
	fps := submitExceptions(t,
		exceptionRecord("KeyError: order 123 not found", ""),
		exceptionRecord("KeyError: order 98765 not found", ""),
		exceptionRecord("KeyError: customer 5 not found", ""),
	)
	if fps[0] == "" || fps[0] != fps[1] {
		t.Fatalf("fingerprints %v: ids in the message must not matter", fps)
	}
	if fps[0] == fps[2] {
		t.Fatalf("fingerprints %v: different messages must differ", fps)
	}
}

func TestExceptionsWithDifferentTopInAppFramesDoNotShareAFingerprint(t *testing.T) {
	trace := func(file, fn string) string {
		return "Traceback (most recent call last):\n  File \"" + file + "\", line 7, in " + fn + "\n    boom()\nValueError: boom"
	}
	fps := submitExceptions(t,
		exceptionRecord("ValueError: boom", trace("/app/a.py", "charge")),
		exceptionRecord("ValueError: boom", trace("/app/b.py", "refund")),
		exceptionRecord("ValueError: boom", trace("/app/a.py", "charge")),
	)
	if fps[0] == fps[1] {
		t.Fatalf("fingerprints %v: different frames must differ", fps)
	}
	if fps[0] != fps[2] {
		t.Fatalf("fingerprints %v: same frame must group", fps)
	}
}

func TestOrdinaryLogsHaveNoFingerprint(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"logs":[{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","level":"error","logger_name":"app","message":"plain"}]}`
	if rec := post(t, h, "/v1/logs", body, nil); rec.Code != http.StatusOK || len(sink.logs) != 1 {
		t.Fatalf("code %d %s", rec.Code, rec.Body)
	}
	if l := sink.logs[0]; l.Fingerprint != "" || l.FingerprintVersion != 0 {
		t.Fatalf("log fingerprint = %q v%d", l.Fingerprint, l.FingerprintVersion)
	}
}
