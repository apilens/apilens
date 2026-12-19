//go:build integration

package incidents_test

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/pipeline"
)

func (f *evidenceFixture) insertLogs(t *testing.T, rows ...pipeline.LogRow) {
	t.Helper()
	for i := range rows {
		rows[i].ProjectID, rows[i].Environment = f.seed.ProjectID, "production"
		if rows[i].AppID == uuid.Nil {
			rows[i].AppID = f.seed.AppID
		}
		rows[i].LogID = uuid.Must(uuid.NewV7())
	}
	if err := pipeline.ClickHouseInserters(f.conn).Logs(f.ctx, rows); err != nil {
		t.Fatal(err)
	}
}

func worstSample(t *testing.T, v incidents.EvidenceView) incidents.EvidenceSample {
	t.Helper()
	for _, s := range v.Samples {
		if s.Role == incidents.SampleWorst {
			return s
		}
	}
	t.Fatal("no worst sample")
	return incidents.EvidenceSample{}
}

// workTrace is the trace of the worst sample in failingTraffic.
var workTrace = fmt.Sprintf("%032x", 2)

func (f *evidenceFixture) worstAt() time.Time { return f.started.Add(5 * time.Minute) }

// TestEvidenceKeepsSampleLogs: a sample keeps its trace's Application logs in
// time order, redacted with the policy current at capture; a bundle is written
// at schema version 3.
func TestEvidenceKeepsSampleLogs(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	at := f.worstAt()
	f.insertLogs(t,
		pipeline.LogRow{Timestamp: at.Add(30 * time.Millisecond), Level: "WARNING", Message: "retrying token=abc", TraceID: workTrace, SpanID: "00000000000000ff", RequestSpanID: fmt.Sprintf("%016x", 2), Attributes: map[string]string{"loyaltyid": "LX-9912", "attempt": "2"}},
		pipeline.LogRow{Timestamp: at.Add(10 * time.Millisecond), Level: "INFO", Message: "charging card", TraceID: workTrace, SpanID: fmt.Sprintf("%016x", 2), Attributes: map[string]string{}},
		pipeline.LogRow{Timestamp: at.Add(time.Second), Level: "INFO", Message: "other trace", TraceID: fmt.Sprintf("%032x", 99)},
	)
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO privacy_policies (id, project_id, mask_body_fields) VALUES ($1, $2, '{loyaltyid}')`, uuid.New(), f.seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	f.capture(t)

	v := f.evidence(t, inc.ID, 0)
	if v.SchemaVersion != 3 || incidents.EvidenceSchemaVersion != 3 {
		t.Fatalf("schema version = %d (const %d), want 3", v.SchemaVersion, incidents.EvidenceSchemaVersion)
	}
	s := worstSample(t, v)
	if len(s.Logs) != 2 || s.LogsCut {
		t.Fatalf("logs = %+v cut=%v, want the trace's two lines uncut", s.Logs, s.LogsCut)
	}
	if s.Logs[0].Message != "charging card" || s.Logs[1].Level != "WARNING" {
		t.Fatalf("logs not in time order: %+v", s.Logs)
	}
	w := s.Logs[1]
	if strings.Contains(w.Message, "abc") || w.Attributes["loyaltyid"] != "[redacted]" || w.Attributes["attempt"] != "2" {
		t.Fatalf("log not redacted with the current policy: %+v", w)
	}
	if w.SeverityNumber == 0 || w.TraceID != workTrace || w.RequestSpanID != fmt.Sprintf("%016x", 2) {
		t.Fatalf("log fields = %+v", w)
	}
	for _, o := range v.Samples {
		if o.Role != incidents.SampleWorst && len(o.Logs) != 0 {
			t.Fatalf("%s sample has logs %+v, want none", o.Role, o.Logs)
		}
		if o.Logs == nil {
			t.Fatalf("%s sample logs is nil, want an empty list", o.Role)
		}
	}
}

// TestEvidenceLogsOverTheCap: over MaxSampleLogs, WARNING and above stay, then
// the lines nearest the request, and the sample says it was cut.
func TestEvidenceLogsOverTheCap(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	at := f.worstAt()
	var rows []pipeline.LogRow
	for i := range incidents.MaxSampleLogs + 20 {
		rows = append(rows, pipeline.LogRow{Timestamp: at.Add(time.Duration(i+1) * time.Second), Level: "INFO", Message: fmt.Sprintf("info %03d", i), TraceID: workTrace})
	}
	// the farthest line is the only WARNING and the only ERROR
	far := at.Add(time.Hour)
	rows = append(rows,
		pipeline.LogRow{Timestamp: far, Level: "WARNING", Message: "far warning", TraceID: workTrace},
		pipeline.LogRow{Timestamp: far.Add(time.Second), Level: "ERROR", Message: "far error", TraceID: workTrace},
	)
	f.insertLogs(t, rows...)
	f.capture(t)

	s := worstSample(t, f.evidence(t, inc.ID, 0))
	if len(s.Logs) != incidents.MaxSampleLogs || !s.LogsCut {
		t.Fatalf("%d logs cut=%v, want %d and cut", len(s.Logs), s.LogsCut, incidents.MaxSampleLogs)
	}
	have := map[string]bool{}
	for i, l := range s.Logs {
		have[l.Message] = true
		if i > 0 && l.Time.Before(s.Logs[i-1].Time) {
			t.Fatal("logs not in time order")
		}
	}
	if !have["far warning"] || !have["far error"] {
		t.Fatal("WARNING and above must be kept first")
	}
	if !have["info 000"] || !have["info 197"] || have["info 198"] || have["info 221"] {
		t.Fatalf("INFO lines are not the ones nearest the request: %v", have)
	}
}

// TestEvidenceDiagnosisIgnoresSampleLogs: capture keeps the logs with no Logs
// section configured, and INFO and WARNING lines change nothing in the
// Diagnosis.
func TestEvidenceDiagnosisIgnoresSampleLogs(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.capture(t)
	want := f.evidence(t, inc.ID, 0)

	f.insertLogs(t,
		pipeline.LogRow{Timestamp: f.worstAt().Add(time.Millisecond), Level: "INFO", Message: "charging", TraceID: workTrace},
		pipeline.LogRow{Timestamp: f.worstAt().Add(2 * time.Millisecond), Level: "WARNING", Message: "slow", TraceID: workTrace},
	)
	f.clock = f.now.Add(6 * time.Minute)
	f.capture(t)
	got := f.evidence(t, inc.ID, 0)
	if len(worstSample(t, got).Logs) != 2 {
		t.Fatalf("logs = %+v, want the two new lines", worstSample(t, got).Logs)
	}
	if !reflect.DeepEqual(got.Diagnosis, want.Diagnosis) {
		t.Fatalf("diagnosis changed with INFO and WARNING lines:\n got %+v\nwant %+v", got.Diagnosis, want.Diagnosis)
	}
}

// TestEvidenceVersionTwoBundle: a stored version 2 bundle reads back at schema
// version 2 with no logs.
func TestEvidenceVersionTwoBundle(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	bundle := `{"truncated":false,"samples":[{"role":"worst","request":{"timestamp":"2026-01-01T00:00:00Z"},"trace":[]}]}`
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO incident_evidence (incident_id, version, schema_version, captured_at, frozen, redaction_version, window_start, window_end, bundle, bundle_bytes)
		VALUES ($1, 1, 2, $2, true, 'p1-x', $2, $2, $3::jsonb, $4)`, inc.ID, f.now, bundle, len(bundle)); err != nil {
		t.Fatal(err)
	}
	v := f.evidence(t, inc.ID, 0)
	if v.SchemaVersion != 2 || len(v.Samples) != 1 || v.Samples[0].Logs == nil || len(v.Samples[0].Logs) != 0 || v.Samples[0].LogsCut {
		t.Fatalf("view = %+v, want schema 2 with an empty log list", v)
	}
}

// TestEvidenceLogRedactedWithItsOwnAppPolicy: a log written by another app in
// the sample's trace is redacted with that app's policy, not the sample app's.
func TestEvidenceLogRedactedWithItsOwnAppPolicy(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	other := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, 'other', 'Other')`, other, f.seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO privacy_policies (id, project_id, app_id, mask_body_fields) VALUES ($1, $2, $3, '{loyaltyid}')`, uuid.New(), f.seed.ProjectID, other); err != nil {
		t.Fatal(err)
	}
	f.insertLogs(t,
		pipeline.LogRow{Timestamp: f.worstAt().Add(10 * time.Millisecond), Level: "INFO", Message: "own", TraceID: workTrace, Attributes: map[string]string{"loyaltyid": "LX-1"}},
		pipeline.LogRow{Timestamp: f.worstAt().Add(20 * time.Millisecond), Level: "INFO", AppID: other, Message: "other", TraceID: workTrace, Attributes: map[string]string{"loyaltyid": "LX-2"}},
	)
	f.capture(t)

	for _, l := range worstSample(t, f.evidence(t, inc.ID, 0)).Logs {
		want := map[string]string{"own": "LX-1", "other": privacy.Redacted}[l.Message]
		if l.Attributes["loyaltyid"] != want {
			t.Fatalf("%s log loyaltyid = %q, want %q", l.Message, l.Attributes["loyaltyid"], want)
		}
	}
}

// TestEvidenceRecaptureKeepsLateLogs: a log that arrives after a capture is in
// the next capture of the same Incident.
func TestEvidenceRecaptureKeepsLateLogs(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.insertLogs(t, pipeline.LogRow{Timestamp: f.worstAt().Add(time.Millisecond), Level: "INFO", Message: "early", TraceID: workTrace})
	f.capture(t)
	if n := len(worstSample(t, f.evidence(t, inc.ID, 0)).Logs); n != 1 {
		t.Fatalf("%d logs after the first capture, want 1", n)
	}

	f.insertLogs(t, pipeline.LogRow{Timestamp: f.worstAt().Add(2 * time.Millisecond), Level: "ERROR", Message: "late", TraceID: workTrace})
	f.clock = f.now.Add(6 * time.Minute)
	f.capture(t)
	logs := worstSample(t, f.evidence(t, inc.ID, 0)).Logs
	if len(logs) != 2 || logs[1].Message != "late" {
		t.Fatalf("logs = %+v, want the early and the late line", logs)
	}
}
