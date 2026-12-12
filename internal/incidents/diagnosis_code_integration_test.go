//go:build integration

package incidents_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/stacktrace"
)

const pyCharge = "Traceback (most recent call last):\n" +
	"  File \"/usr/lib/python3.12/site-packages/stripe/api.py\", line 9, in post\n    resp = send(token=\"tok_live_9912\")\n" +
	"  File \"/app/billing/charge.py\", line 42, in charge\n    gateway.post(token=\"tok_live_9912\")\n" +
	"ValueError: card declined for token=tok_live_9912"

// stackIssue inserts an exception Issue holding the stack of payload, with the
// log of its latest occurrence, and returns its id.
func (f *evidenceFixture) stackIssue(t *testing.T, fingerprint, payload string) uuid.UUID {
	t.Helper()
	return f.stackIssueWithDebugIDs(t, fingerprint, payload, nil)
}

// stackIssueWithDebugIDs is stackIssue for frames the SDK sent Debug IDs for.
func (f *evidenceFixture) stackIssueWithDebugIDs(t *testing.T, fingerprint, payload string, debugIDs map[string]string) uuid.UUID {
	t.Helper()
	parsed := stacktrace.Parse(payload)
	if parsed != nil {
		parsed.AttachDebugIDs(debugIDs)
	}
	var frames any
	if parsed != nil {
		frames = parsed.JSON()
	}
	id := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO issues (id, project_id, app_id, fingerprint, fingerprint_version, source, title, culprit, stack_frames, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, 1, 'exception', 'ValueError: card declined', 'billing/charge.py in charge', $5::jsonb, $6, $6)`,
		id, f.seed.ProjectID, f.seed.AppID, fingerprint, frames, f.started); err != nil {
		t.Fatal(err)
	}
	if err := pipeline.ClickHouseInserters(f.conn).Logs(f.ctx, []pipeline.LogRow{{
		ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: "production", Timestamp: f.started.Add(3 * time.Minute),
		Level: "ERROR", Message: "card declined", LoggerName: "apilens.exception", Payload: payload,
		Fingerprint: fingerprint, FingerprintVersion: 1, Frames: parsed.JSON(),
	}}); err != nil {
		t.Fatal(err)
	}
	return id
}

func (f *evidenceFixture) codeRow(t *testing.T, id uuid.UUID) incidents.DiagnosisAnswer {
	t.Helper()
	f.clock = f.clock.Add(6 * time.Minute)
	f.capture(t)
	d := f.evidence(t, id, 0).Diagnosis
	if d == nil {
		t.Fatal("no Diagnosis")
	}
	return d.Code
}

// TestCodeRowShowsTheCausesFrames: the Cause's Python stack gives a Found code
// row naming its top in-app frame, and the Evidence holds the frames and the
// raw text.
func TestCodeRowShowsTheCausesFrames(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	issue := f.stackIssue(t, "c0c0c0c0c0c0c0c0", pyCharge)
	f.setCause(t, inc.ID, "c0c0c0c0c0c0c0c0")

	code := f.codeRow(t, inc.ID)
	if code.State != incidents.DiagnosisFound || !strings.Contains(code.Reason, "/app/billing/charge.py:42") || !strings.Contains(code.Reason, "charge") {
		t.Fatalf("code = %+v, want Found at the top in-app frame", code)
	}
	if strings.Contains(code.Reason, "card declined") {
		t.Fatalf("reason %q repeats the Cause's title", code.Reason)
	}
	st := code.Stack
	if st == nil || st.IssueID != issue || !st.Untrusted {
		t.Fatalf("stack = %+v, want the Cause's stack, untrusted", st)
	}
	frames := st.Stack.Exceptions[0].Frames
	if len(frames) != 2 || frames[0].File != "/app/billing/charge.py" || !frames[0].InApp || frames[1].InApp {
		t.Fatalf("frames = %+v, want the innermost (in-app) frame first", frames)
	}
	if !strings.HasPrefix(st.Raw, "Traceback (most recent call last):") {
		t.Fatalf("raw = %q, want the raw stack text", st.Raw)
	}
}

// TestCodeRowIsNotKnownWithItsReason: no Cause, a response-only Cause and a
// stack without in-app frames each give Not known and say why.
func TestCodeRowIsNotKnownWithItsReason(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)

	if code := f.codeRow(t, inc.ID); code.State != incidents.DiagnosisNotKnown || code.Reason != "The Incident has no Cause" || code.Stack != nil {
		t.Fatalf("no Cause: %+v", code)
	}

	f.issue(t, "a1a1a1a1a1a1a1a1", "412 Insufficient disk space", 412)
	f.setCause(t, inc.ID, "a1a1a1a1a1a1a1a1")
	if code := f.codeRow(t, inc.ID); code.State != incidents.DiagnosisNotKnown || !strings.Contains(code.Reason, "error response without an exception") || code.Stack != nil {
		t.Fatalf("response Issue: %+v", code)
	}

	libOnly := "Traceback (most recent call last):\n  File \"/usr/lib/python3.12/site-packages/stripe/api.py\", line 9, in post\n    send()\nValueError: x"
	f.stackIssue(t, "b2b2b2b2b2b2b2b2", libOnly)
	f.setCause(t, inc.ID, "b2b2b2b2b2b2b2b2")
	code := f.codeRow(t, inc.ID)
	if code.State != incidents.DiagnosisNotKnown || !strings.Contains(code.Reason, "no in-app frames") {
		t.Fatalf("library-only stack: %+v", code)
	}
	if code.Stack == nil || len(code.Stack.Stack.Exceptions[0].Frames) != 1 {
		t.Fatalf("stack = %+v, want the stack kept in Evidence", code.Stack)
	}
}

// TestCodeRowRedactsTheStack: a deny-listed value in a source line, a message
// or the raw text is redacted at capture and the stack is marked untrusted.
func TestCodeRowRedactsTheStack(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.stackIssue(t, "c0c0c0c0c0c0c0c0", pyCharge)
	f.setCause(t, inc.ID, "c0c0c0c0c0c0c0c0")

	code := f.codeRow(t, inc.ID)
	st := code.Stack
	if st == nil || !st.Untrusted {
		t.Fatalf("stack = %+v, want untrusted", st)
	}
	var all strings.Builder
	all.WriteString(st.Raw + code.Reason)
	for _, e := range st.Stack.Exceptions {
		all.WriteString(e.Message)
		for _, fr := range e.Frames {
			all.WriteString(fr.Source + fr.Function + fr.File)
		}
	}
	if strings.Contains(all.String(), "tok_live_9912") {
		t.Fatalf("the token survived redaction: %s", all.String())
	}
	if !strings.Contains(st.Raw, "token=[redacted]") || !strings.Contains(st.Stack.Exceptions[0].Frames[0].Source, "[redacted]") {
		t.Fatalf("raw %q / source %q, want [redacted] in place of the value", st.Raw, st.Stack.Exceptions[0].Frames[0].Source)
	}
}

// TestCodeRowStackSurvivesTheSizeLimit: the bundle is cut by spans, never by
// frames, for a 1,000-frame JVM stack and a Python RecursionError.
func TestCodeRowStackSurvivesTheSizeLimit(t *testing.T) {
	jvm := "java.lang.StackOverflowError: deep\n"
	for i := range 1000 {
		jvm += fmt.Sprintf("\tat com.shop.checkout.Handler%d.handle(Handler%d.java:%d)\n", i, i, i+1)
	}
	py := "Traceback (most recent call last):\n"
	for i := range 1000 {
		py += fmt.Sprintf("  File \"/app/shop/recurse.py\", line %d, in walk\n    return walk(node.child)\n", i+1)
	}
	py += "RecursionError: maximum recursion depth exceeded"

	for name, payload := range map[string]string{"jvm": jvm, "python": py} {
		t.Run(name, func(t *testing.T) {
			f := newEvidenceFixture(t)
			inc := f.openIncident(t, "", 0)
			f.failingTraffic(t)
			f.stackIssue(t, "d3d3d3d3d3d3d3d3", payload)
			f.setCause(t, inc.ID, "d3d3d3d3d3d3d3d3")

			big := strings.Repeat("x", 20<<10)
			r := f.request(f.started.Add(11*time.Minute), "GET", "/huge", 500, 5000, "c1")
			r.TraceID, r.SpanID = fmt.Sprintf("%032x", 99), fmt.Sprintf("%016x", 99)
			f.insert(t, r)
			spans := make([]pipeline.SpanRow, incidents.MaxTraceSpans)
			for i := range spans {
				spans[i] = f.span(r.TraceID, fmt.Sprintf("%016x", i+1), "", big, f.started.Add(11*time.Minute))
			}
			f.insertSpans(t, spans...)

			code := f.codeRow(t, inc.ID)
			v := f.evidence(t, inc.ID, 0)
			if !v.Truncated {
				t.Fatal("bundle was not cut; the fixture is too small")
			}
			if code.State != incidents.DiagnosisFound || code.Stack == nil || len(code.Stack.Stack.Exceptions[0].Frames) != 1000 {
				t.Fatalf("code = %+v, want every one of the 1000 frames", code)
			}
			if len(code.Stack.Raw) > incidents.MaxEvidenceStackBytes {
				t.Fatalf("raw is %d bytes, want at most %d", len(code.Stack.Raw), incidents.MaxEvidenceStackBytes)
			}
			if n := evidenceBytes(t, f, inc.ID); n > incidents.MaxEvidenceBytes {
				t.Fatalf("bundle is %d bytes, want at most %d", n, incidents.MaxEvidenceBytes)
			}
		})
	}
}

func evidenceBytes(t *testing.T, f *evidenceFixture, id uuid.UUID) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(f.ctx, `SELECT bundle_bytes FROM incident_evidence WHERE incident_id = $1 ORDER BY version DESC LIMIT 1`, id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
