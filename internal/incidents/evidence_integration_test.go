//go:build integration

package incidents_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

type evidenceFixture struct {
	*impactFixture
	clock time.Time
}

func newEvidenceFixture(t *testing.T) *evidenceFixture {
	t.Helper()
	f := &evidenceFixture{impactFixture: newImpactFixture(t)}
	f.clock = f.now
	return f
}

func (f *evidenceFixture) capture(t *testing.T) {
	t.Helper()
	c := incidents.NewCapturer(f.pool, incidents.NewReader(f.conn), testutil.Logger(t), incidents.CaptureOptions{Now: func() time.Time { return f.clock }})
	if err := c.Run(f.ctx); err != nil {
		t.Fatal(err)
	}
}

func (f *evidenceFixture) evidence(t *testing.T, id uuid.UUID, version int) incidents.EvidenceView {
	t.Helper()
	v, err := incidents.LoadEvidence(f.ctx, f.pool, id, version)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

// content is what a version holds, without the list of versions that changes as new ones are captured.
func content(v incidents.EvidenceView) string {
	raw, _ := json.Marshal([]any{v.Version, v.CapturedAt, v.Frozen, v.RedactionVersion, v.Window, v.EvidenceBundle})
	return string(raw)
}

func (f *evidenceFixture) actor(t *testing.T) incidents.Actor {
	t.Helper()
	user := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO users (id, email) VALUES ($1, $2)`, user, user.String()+"@example.com"); err != nil {
		t.Fatal(err)
	}
	return incidents.Actor{UserID: user, Label: "Ada"}
}

func (f *evidenceFixture) resolve(t *testing.T, id uuid.UUID) {
	t.Helper()
	if _, err := incidents.Resolve(f.ctx, db.New(f.pool), id, f.actor(t)); err != nil {
		t.Fatal(err)
	}
}

func (f *evidenceFixture) span(trace, span, parent, name string, at time.Time) pipeline.SpanRow {
	return pipeline.SpanRow{
		ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: "production", Timestamp: at, TraceID: trace, SpanID: span,
		ParentSpanID: parent, Name: name, Kind: "server", DurationMs: 12, Status: "ok", Attributes: map[string]string{},
	}
}

func (f *evidenceFixture) insertSpans(t *testing.T, rows ...pipeline.SpanRow) {
	t.Helper()
	if err := pipeline.ClickHouseInserters(f.conn).Spans(f.ctx, rows); err != nil {
		t.Fatal(err)
	}
}

// failingTraffic is three failing requests, each with a trace, among good ones:
// the first at +1m, the worst (the slowest server error) at +5m and the latest
// at +9m.
func (f *evidenceFixture) failingTraffic(t *testing.T) {
	t.Helper()
	at := func(m int) time.Time { return f.started.Add(time.Duration(m) * time.Minute) }
	first := f.request(at(1), "GET", "/cart", 503, 40, "c1")
	worst := f.request(at(5), "POST", "/pay", 500, 900, "c2")
	latest := f.request(at(9), "GET", "/cart", 502, 60, "")
	for i, r := range []*pipeline.RequestRow{&first, &worst, &latest} {
		r.TraceID, r.SpanID = fmt.Sprintf("%032x", i+1), fmt.Sprintf("%016x", i+1)
		r.Release, r.InstanceID = "v2", "i-1"
	}
	worst.RequestPayload = `{"card_number":"4111","note":"ok","loyaltyid":"LX-9912"}`
	worst.RequestHeaders = `{"Authorization":"Bearer abc","Accept":"application/json"}`
	worst.ResponsePayload = `{"message":"upstream timeout"}`
	rows := []pipeline.RequestRow{f.request(at(0), "GET", "/cart", 200, 10, "ok"), first, worst, latest, f.request(at(10), "GET", "/cart", 200, 10, "ok")}
	ingest.StampResponseFingerprints(rows)
	f.insert(t, rows...)
	f.insertSpans(t,
		f.span(first.TraceID, first.SpanID, "", "GET /cart", at(1)),
		f.span(worst.TraceID, worst.SpanID, "", "POST /pay", at(5)),
		f.span(worst.TraceID, "00000000000000ff", worst.SpanID, "SELECT payments", at(5).Add(time.Millisecond)),
		f.span(latest.TraceID, latest.SpanID, "", "GET /cart", at(9)),
	)
}

// TestEvidenceBundle: an open Incident captures every part of the bundle,
// refreshes the same version every five minutes, and not before.
func TestEvidenceBundle(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.capture(t)

	v := f.evidence(t, inc.ID, 0)
	if !v.Captured || v.Version != 1 || v.Frozen || v.SchemaVersion != incidents.EvidenceSchemaVersion || v.RedactionVersion == "" {
		t.Fatalf("view = %+v, want captured version 1, not frozen", v)
	}
	if len(v.Samples) != 3 {
		t.Fatalf("%d samples, want first, latest and worst", len(v.Samples))
	}
	byRole := map[incidents.SampleRole]incidents.EvidenceSample{}
	for _, s := range v.Samples {
		byRole[s.Role] = s
	}
	if got := byRole[incidents.SampleFirst].Request; got.StatusCode != 503 || got.Path != "/cart" {
		t.Fatalf("first = %+v", got)
	}
	if got := byRole[incidents.SampleLatest].Request; got.StatusCode != 502 || got.ConsumerID != "" {
		t.Fatalf("latest = %+v", got)
	}
	worst := byRole[incidents.SampleWorst]
	if worst.Request.StatusCode != 500 || worst.Request.ResponseTimeMs != 900 || worst.Request.Release != "v2" || worst.Request.Instance != "i-1" {
		t.Fatalf("worst = %+v", worst.Request)
	}
	if len(worst.Trace) != 2 || worst.Trace[0].Name != "POST /pay" || worst.Trace[1].ParentSpanID != worst.Request.SpanID {
		t.Fatalf("worst trace = %+v, want its two spans", worst.Trace)
	}
	if len(v.Breakdowns.Dimensions) == 0 {
		t.Fatal("no Breakdowns in the bundle")
	}
	if v.AffectedConsumers.Count != 2 || len(v.AffectedConsumers.Consumers) != 2 || v.AffectedConsumers.Anonymous.Failures != 1 {
		t.Fatalf("affected consumers = %+v, want c1, c2 and one anonymous failure", v.AffectedConsumers)
	}
	if v.Curve.ResolutionS != 60 || len(v.Curve.Windows) == 0 || len(v.Curve.AlertBands) != 1 {
		t.Fatalf("curve = %+v, want a window and the Incident's Alert band", v.Curve)
	}
	var requests, failures int64
	for _, w := range v.Curve.Windows {
		for _, p := range w.Points {
			requests += p.Requests
			failures += p.Failures
		}
	}
	if requests == 0 || failures == 0 {
		t.Fatalf("curve points hold %d requests and %d failures, want the traffic", requests, failures)
	}
	if v.Issues == nil {
		t.Fatal("issues is null, want a list")
	}

	f.clock = f.now.Add(4 * time.Minute)
	f.capture(t)
	if got := f.evidence(t, inc.ID, 0).CapturedAt; !got.Equal(v.CapturedAt) {
		t.Fatalf("captured again after 4 minutes: %v", got)
	}
	f.clock = f.now.Add(6 * time.Minute)
	f.capture(t)
	if got := f.evidence(t, inc.ID, 0); got.Version != 1 || !got.CapturedAt.After(v.CapturedAt) {
		t.Fatalf("after 6 minutes: version %d captured %v, want version 1 refreshed", got.Version, got.CapturedAt)
	}
}

// TestEvidenceFrozenAndReopen: a resolved Incident's version is frozen and
// never changes, and a reopen captures into version 2 and keeps version 1.
func TestEvidenceFrozenAndReopen(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.capture(t)
	f.resolve(t, inc.ID)
	f.capture(t)

	v1 := f.evidence(t, inc.ID, 0)
	if v1.Version != 1 || !v1.Frozen {
		t.Fatalf("after resolve: version %d frozen %v, want version 1 frozen", v1.Version, v1.Frozen)
	}
	frozen := content(v1)

	// More failures arrive and time passes: the frozen version stays as it was.
	f.insert(t, f.request(f.started.Add(11*time.Minute), "GET", "/late", 500, 10, "c9"))
	f.clock = f.now.Add(time.Hour)
	f.capture(t)
	if again := content(f.evidence(t, inc.ID, 1)); again != frozen {
		t.Fatalf("frozen version changed:\n%s\n%s", frozen, again)
	}

	if _, err := incidents.Reopen(f.ctx, db.New(f.pool), inc.ID, f.actor(t)); err != nil {
		t.Fatal(err)
	}
	f.capture(t)
	v2 := f.evidence(t, inc.ID, 0)
	if v2.Version != 2 || v2.Frozen || len(v2.Versions) != 2 {
		t.Fatalf("after reopen: version %d frozen %v versions %v, want a new open version 2", v2.Version, v2.Frozen, v2.Versions)
	}
	if content(f.evidence(t, inc.ID, 1)) != frozen {
		t.Fatal("reopen changed version 1")
	}
	f.resolve(t, inc.ID)
	f.capture(t)
	if got := f.evidence(t, inc.ID, 0); got.Version != 2 || !got.Frozen {
		t.Fatalf("after the second resolve: version %d frozen %v, want version 2 frozen", got.Version, got.Frozen)
	}
	if _, err := incidents.LoadEvidence(f.ctx, f.pool, inc.ID, 3); err == nil {
		t.Fatal("version 3 exists, want an error")
	}
}

// TestEvidenceRedaction: a field added to the project's redaction rules after
// the request was ingested but before capture is masked in the Evidence, and
// the redaction version records the change.
func TestEvidenceRedaction(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.capture(t)

	worstBody := func(v incidents.EvidenceView) incidents.EvidenceRequest {
		for _, s := range v.Samples {
			if s.Role == incidents.SampleWorst {
				return s.Request
			}
		}
		t.Fatal("no worst sample")
		return incidents.EvidenceRequest{}
	}
	before := f.evidence(t, inc.ID, 0)
	if got := worstBody(before).RequestPayload; !strings.Contains(got, "LX-9912") {
		t.Fatalf("payload = %s, want the unmasked loyaltyid before the rule exists", got)
	}

	if _, err := f.pool.Exec(f.ctx, `INSERT INTO privacy_policies (id, project_id, mask_body_fields) VALUES ($1, $2, '{loyaltyid}')`, uuid.New(), f.seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	f.clock = f.now.Add(6 * time.Minute)
	f.capture(t)
	after := f.evidence(t, inc.ID, 0)
	got := worstBody(after)
	if strings.Contains(got.RequestPayload, "LX-9912") || !strings.Contains(got.RequestPayload, `"loyaltyid":"[redacted]"`) {
		t.Fatalf("payload = %s, want loyaltyid redacted", got.RequestPayload)
	}
	if strings.Contains(got.RequestPayload, "4111") || strings.Contains(got.RequestHeaders, "Bearer abc") {
		t.Fatalf("default rules not applied: %s %s", got.RequestPayload, got.RequestHeaders)
	}
	if !strings.Contains(got.RequestPayload, `"note":"ok"`) || !strings.Contains(got.RequestHeaders, "application/json") {
		t.Fatalf("redaction masked more than the rules: %s %s", got.RequestPayload, got.RequestHeaders)
	}
	if after.RedactionVersion == before.RedactionVersion {
		t.Fatalf("redaction version %q did not change with the rules", after.RedactionVersion)
	}
}

// TestEvidenceCaps: a trace longer than MaxTraceSpans is cut to it.
func TestEvidenceCaps(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	r := f.request(f.started.Add(time.Minute), "GET", "/cart", 500, 40, "c1")
	r.TraceID, r.SpanID = fmt.Sprintf("%032x", 7), fmt.Sprintf("%016x", 7)
	f.insert(t, r)
	spans := make([]pipeline.SpanRow, incidents.MaxTraceSpans+50)
	for i := range spans {
		spans[i] = f.span(r.TraceID, fmt.Sprintf("%016x", i+1), "", fmt.Sprintf("span %d", i), f.started.Add(time.Minute+time.Duration(i)*time.Millisecond))
	}
	f.insertSpans(t, spans...)
	f.capture(t)
	v := f.evidence(t, inc.ID, 0)
	if len(v.Samples) == 0 || len(v.Samples[0].Trace) != incidents.MaxTraceSpans {
		t.Fatalf("trace has %d spans, want %d", len(v.Samples[0].Trace), incidents.MaxTraceSpans)
	}
}

// TestEvidenceRetention: Evidence older than 400 days is deleted and newer
// Evidence is kept.
func TestEvidenceRetention(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	insert := func(version int, age time.Duration) {
		t.Helper()
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO incident_evidence (incident_id, version, schema_version, captured_at, frozen, redaction_version, window_start, window_end, bundle, bundle_bytes)
			VALUES ($1, $2, 1, $3, true, 'p1-x', $3, $3, '{}', 2)`, inc.ID, version, f.now.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}
	insert(1, 401*24*time.Hour)
	insert(2, 399*24*time.Hour)
	n, err := incidents.PurgeEvidence(f.ctx, f.pool, f.now)
	if err != nil || n != 1 {
		t.Fatalf("PurgeEvidence = %d, %v, want 1 deleted", n, err)
	}
	if v := f.evidence(t, inc.ID, 0); len(v.Versions) != 1 || v.Versions[0] != 2 {
		t.Fatalf("versions = %v, want only the newer one", v.Versions)
	}
}

// TestEvidenceOfOldResolvedIncident: an Incident that resolved long ago with
// no Evidence is not captured (its raw data is gone), but a freshly resolved
// one that never got a capture still is.
func TestEvidenceOfOldResolvedIncident(t *testing.T) {
	f := newEvidenceFixture(t)
	old := f.openIncident(t, "", 0)
	if _, err := f.pool.Exec(f.ctx, `UPDATE incidents SET state = 'resolved', resolved_at = $2 WHERE id = $1`, old.ID, f.now.Add(-48*time.Hour)); err != nil {
		t.Fatal(err)
	}
	fresh := f.openIncident(t, "", 0)
	f.resolve(t, fresh.ID)
	f.capture(t)
	if v := f.evidence(t, old.ID, 0); v.Captured {
		t.Fatalf("old resolved Incident was captured: %+v", v)
	}
	if v := f.evidence(t, fresh.ID, 0); !v.Captured || !v.Frozen {
		t.Fatalf("fresh resolved Incident: %+v, want captured and frozen", v)
	}
}

// setCause makes the Issue of the Fingerprint the Incident's Cause.
func (f *evidenceFixture) setCause(t *testing.T, id uuid.UUID, fingerprint string) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `UPDATE incidents SET cause_fingerprint = $2, cause_share = 0.8 WHERE id = $1`, id, fingerprint); err != nil {
		t.Fatal(err)
	}
}

// TestEvidenceDiagnosis: an open Incident gets a Diagnosis with three
// answers; it changes on refresh when the Cause appears, freezes at resolve,
// and a reopen captures a fresh version with its own Diagnosis.
func TestEvidenceDiagnosis(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.capture(t)

	d := f.evidence(t, inc.ID, 0).Diagnosis
	if d == nil {
		t.Fatal("no Diagnosis in the bundle")
	}
	if d.Origin.State != incidents.DiagnosisFound || !strings.Contains(d.Origin.Reason, "Storefront") || d.Origin.Numbers["failing_requests"] != 3 {
		t.Fatalf("origin = %+v, want Found in the Incident's own app with 3 failing requests", d.Origin)
	}
	if d.SuspectDeploy.State != incidents.DiagnosisNotKnown || !strings.Contains(d.SuspectDeploy.Reason, "doesn't report its Release") {
		t.Fatalf("suspect deploy = %+v, want Not known: no Release reported", d.SuspectDeploy)
	}
	if d.Code.State != incidents.DiagnosisNotKnown || d.Code.Reason == "" {
		t.Fatalf("code = %+v, want Not known with a reason while there is no Cause", d.Code)
	}
	want := []incidents.NotKnownAnswer{
		{Answer: "suspect_deploy", Reason: d.SuspectDeploy.Reason, Setup: d.SuspectDeploy.Setup},
		{Answer: "code", Reason: d.Code.Reason, Setup: d.Code.Setup},
	}
	if !reflect.DeepEqual(d.NotKnown, want) {
		t.Fatalf("not-known list = %+v, want every Not known answer with its reason and setup: %+v", d.NotKnown, want)
	}

	f.stackIssue(t, inc.ID, pyCharge)
	f.clock = f.now.Add(6 * time.Minute)
	f.capture(t)
	refreshed := f.evidence(t, inc.ID, 0)
	if refreshed.Version != 1 {
		t.Fatalf("version %d, want the same version refreshed", refreshed.Version)
	}
	code := refreshed.Diagnosis.Code
	if code.State != incidents.DiagnosisFound || !strings.Contains(code.Reason, "/app/billing/charge.py:42 in charge") {
		t.Fatalf("code = %+v, want Found naming the Cause's top in-app frame", code)
	}

	f.resolve(t, inc.ID)
	f.capture(t)
	frozen := f.evidence(t, inc.ID, 0)
	if !frozen.Frozen || frozen.Diagnosis == nil || frozen.Diagnosis.Code.State != incidents.DiagnosisFound {
		t.Fatalf("frozen = %+v, want a frozen version with its Diagnosis", frozen)
	}
	f.setCause(t, inc.ID, rateLimit)
	f.clock = f.now.Add(time.Hour)
	f.capture(t)
	if got := content(f.evidence(t, inc.ID, 1)); got != content(frozen) {
		t.Fatal("the frozen Diagnosis changed")
	}

	if _, err := incidents.Reopen(f.ctx, db.New(f.pool), inc.ID, f.actor(t)); err != nil {
		t.Fatal(err)
	}
	f.capture(t)
	v2 := f.evidence(t, inc.ID, 0)
	if v2.Version != 2 || v2.Diagnosis == nil || v2.Diagnosis.Origin.State != incidents.DiagnosisFound {
		t.Fatalf("after reopen: %+v, want version 2 with a fresh Diagnosis", v2)
	}
	if v2.Diagnosis.Code.State != incidents.DiagnosisNotKnown {
		t.Fatalf("reopened code = %+v, want Not known: the Cause's Issue does not exist", v2.Diagnosis.Code)
	}
}

// TestEvidenceDiagnosisSurvivesTheSizeLimit: a bundle over MaxEvidenceBytes
// loses spans but keeps its whole Diagnosis.
func TestEvidenceDiagnosisSurvivesTheSizeLimit(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	f.capture(t)
	want := f.evidence(t, inc.ID, 0)

	big := strings.Repeat("x", 20<<10)
	r := f.request(f.started.Add(11*time.Minute), "GET", "/huge", 500, 5000, "c1")
	r.TraceID, r.SpanID = fmt.Sprintf("%032x", 99), fmt.Sprintf("%016x", 99)
	f.insert(t, r)
	spans := make([]pipeline.SpanRow, incidents.MaxTraceSpans)
	for i := range spans {
		spans[i] = f.span(r.TraceID, fmt.Sprintf("%016x", i+1), "", big, f.started.Add(11*time.Minute))
	}
	f.insertSpans(t, spans...)
	f.clock = f.now.Add(6 * time.Minute)
	f.capture(t)

	got := f.evidence(t, inc.ID, 0)
	if !got.Truncated {
		t.Fatal("bundle was not cut; the fixture is too small")
	}
	if got.Diagnosis == nil || got.Diagnosis.Origin.State != incidents.DiagnosisFound || got.Diagnosis.Origin.Numbers["failing_requests"] != 4 {
		t.Fatalf("diagnosis after cut = %+v, want it whole", got.Diagnosis)
	}
	if !reflect.DeepEqual(got.Diagnosis.SuspectDeploy, want.Diagnosis.SuspectDeploy) || got.Diagnosis.Code.State != want.Diagnosis.Code.State {
		t.Fatalf("diagnosis changed with the cut: %+v", got.Diagnosis)
	}
}

// TestEvidenceVersionOneBundle: a stored version 1 bundle reads without a
// Diagnosis and without an error.
func TestEvidenceVersionOneBundle(t *testing.T) {
	f := newEvidenceFixture(t)
	inc := f.openIncident(t, "", 0)
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO incident_evidence (incident_id, version, schema_version, captured_at, frozen, redaction_version, window_start, window_end, bundle, bundle_bytes)
		VALUES ($1, 1, 1, $2, true, 'p1-x', $2, $2, '{"truncated":false}', 19)`, inc.ID, f.now); err != nil {
		t.Fatal(err)
	}
	v := f.evidence(t, inc.ID, 0)
	if !v.Captured || v.SchemaVersion != 1 || v.Diagnosis != nil {
		t.Fatalf("view = %+v, want a captured version 1 bundle without a Diagnosis", v)
	}
	raw, _ := json.Marshal(v)
	if strings.Contains(string(raw), `"diagnosis"`) {
		t.Fatalf("JSON has a diagnosis key: %s", raw)
	}
}
