//go:build integration

package incidents_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/pipeline"
)

const pyCharge = "Traceback (most recent call last):\n" +
	"  File \"/usr/lib/python3.12/site-packages/stripe/api.py\", line 9, in post\n    resp = send(token=\"tok_live_9912\")\n" +
	"  File \"/app/billing/charge.py\", line 42, in charge\n    gateway.post(token=\"tok_live_9912\")\n" +
	"ValueError: card declined for token=tok_live_9912"

// stackIssue makes the Incident's Cause, as production does, the response
// Issue of its app's most common failing response, with payload logged as an
// exception in those requests' traces. It returns the exception Issue's id.
func (f *evidenceFixture) stackIssue(t *testing.T, incident uuid.UUID, payload string) uuid.UUID {
	t.Helper()
	return f.stackIssueWithDebugIDs(t, incident, payload, nil)
}

// stackIssueWithDebugIDs is stackIssue for frames the SDK sent Debug IDs for.
func (f *evidenceFixture) stackIssueWithDebugIDs(t *testing.T, incident uuid.UUID, payload string, debugIDs map[string]string) uuid.UUID {
	t.Helper()
	cause, issue := f.exceptionsWithDebugIDs(t, f.seed.AppID, "", payload, 0, debugIDs)
	f.setCause(t, incident, cause)
	return issue
}

// exceptionsIn logs payload as an exception in up to n (0: every) traces of
// app's failing requests on path (any path when empty) answered with their
// most common response, fingerprinted as ingest does, and keeps the Issues
// upkeep would: the response one and the exception one with its stack. It
// returns the response Fingerprint and the exception Issue's id.
func (f *impactFixture) exceptionsIn(t *testing.T, app uuid.UUID, path, payload string, n int) (string, uuid.UUID) {
	t.Helper()
	return f.exceptionsWithDebugIDs(t, app, path, payload, n, nil)
}

func (f *impactFixture) exceptionsWithDebugIDs(t *testing.T, app uuid.UUID, path, payload string, n int, debugIDs map[string]string) (string, uuid.UUID) {
	t.Helper()
	var response string
	var status uint16
	if err := f.conn.QueryRow(f.ctx, `SELECT fingerprint, any(status_code) FROM api_requests
		WHERE project_id = ? AND app_id = ? AND fingerprint != '' AND (? = '' OR path = ?)
		GROUP BY fingerprint ORDER BY count() DESC, fingerprint LIMIT 1`, f.seed.ProjectID, app, path, path).Scan(&response, &status); err != nil {
		t.Fatalf("no fingerprinted failing request of the app: %v", err)
	}
	limit := uint64(n)
	if n == 0 {
		limit = 1 << 20
	}
	rows, err := f.conn.Query(f.ctx, `SELECT trace_id, span_id, timestamp, environment FROM api_requests
		WHERE project_id = ? AND app_id = ? AND fingerprint = ? ORDER BY timestamp, trace_id LIMIT ?`, f.seed.ProjectID, app, response, limit)
	if err != nil {
		t.Fatal(err)
	}
	attrs := map[string]string{"exception.type": "ValueError"}
	if debugIDs != nil {
		raw, _ := json.Marshal(debugIDs)
		attrs["exception.debug_ids"] = string(raw)
	}
	var logs []pipeline.LogRow
	for rows.Next() {
		l := pipeline.LogRow{ProjectID: f.seed.ProjectID, AppID: app, Level: "ERROR", Message: "card declined", LoggerName: "apilens.exception", Payload: payload, Attributes: attrs}
		if err := rows.Scan(&l.TraceID, &l.SpanID, &l.Timestamp, &l.Environment); err != nil {
			t.Fatal(err)
		}
		logs = append(logs, l)
	}
	if err := rows.Err(); err != nil || len(logs) == 0 {
		t.Fatalf("no traces to log the exception in (%v)", err)
	}
	ingest.StampFingerprints(logs)
	if err := pipeline.ClickHouseInserters(f.conn).Logs(f.ctx, logs); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, status_code, title, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, 'response', $5, 'error response', $6, $6) ON CONFLICT DO NOTHING`,
		f.seed.ProjectID, app, response, fingerprint.Version, int(status), f.started); err != nil {
		t.Fatal(err)
	}
	var id uuid.UUID
	var frames any
	if logs[0].Frames != "" {
		frames = logs[0].Frames
	}
	if err := f.pool.QueryRow(f.ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, title, culprit, stack_frames, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, 'exception', 'ValueError: card declined', 'billing/charge.py in charge', $5::jsonb, $6, $6)
		ON CONFLICT (project_id, app_id, fingerprint_version, fingerprint) DO UPDATE SET updated_at = now() RETURNING id`,
		f.seed.ProjectID, app, logs[0].Fingerprint, logs[0].FingerprintVersion, frames, f.started).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return response, id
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

// TestCodeRowShowsTheCausesFrames: the exception logged in the traces of the
// Cause's error responses gives a Found code row naming its top in-app frame,
// and the Evidence holds the frames and the raw text.
func TestCodeRowShowsTheCausesFrames(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	issue := f.stackIssue(t, inc.ID, pyCharge)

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
	if d := f.evidence(t, inc.ID, 0).Diagnosis; d.CauseStack != nil {
		t.Fatalf("cause stack = %+v, want it stored once, as the code row's", d.CauseStack)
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
	f.stackIssue(t, inc.ID, libOnly)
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
	f.stackIssue(t, inc.ID, pyCharge)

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
			f.stackIssue(t, inc.ID, payload)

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
