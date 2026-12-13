package alerts

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/email"
	"github.com/apilens/apilens/internal/incidents"
)

var sampleDiagnosis = &incidents.Diagnosis{
	Origin:        incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments (INC-12)", Numbers: map[string]float64{"failing_requests": 120}},
	SuspectDeploy: incidents.DiagnosisAnswer{State: incidents.DiagnosisNotKnown, Reason: "Deploys are not tracked yet", Numbers: map[string]float64{}},
	Code:          incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments/charge.py:88", Numbers: map[string]float64{}},
	Deploys:       []incidents.DeployCandidate{},
	NotKnown:      []incidents.NotKnownAnswer{{Answer: "suspect_deploy", Reason: "Deploys are not tracked yet"}},
}

// fakeEvidence is an EvidenceSource: versions of one Incident's Evidence, and a
// capture that adds the first one, instantly or only once its context ends.
type fakeEvidence struct {
	mu       sync.Mutex
	versions []incidents.EvidenceView
	// capture runs on CaptureIncident; nil adds firstCapture at once.
	capture      func(ctx context.Context) error
	firstCapture incidents.EvidenceView
	captures     int
}

func (f *fakeEvidence) Evidence(_ context.Context, _ uuid.UUID, version int) (incidents.EvidenceView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.versions) == 0 && version == 0 {
		return incidents.EvidenceView{}, nil
	}
	if version == 0 {
		version = len(f.versions)
	}
	if version < 1 || version > len(f.versions) {
		return incidents.EvidenceView{}, incidents.ErrNoEvidenceVersion
	}
	return f.versions[version-1], nil
}

func (f *fakeEvidence) CaptureIncident(ctx context.Context, _ uuid.UUID) error {
	f.mu.Lock()
	f.captures++
	capture := f.capture
	f.mu.Unlock()
	if capture != nil {
		return capture(ctx)
	}
	f.add(f.firstCapture)
	return nil
}

func (f *fakeEvidence) add(v incidents.EvidenceView) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v.Captured, v.Version = true, len(f.versions)+1
	f.versions = append(f.versions, v)
}

func (f *fakeEvidence) captureCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.captures
}

func viewWith(d *incidents.Diagnosis, frozen bool, at time.Time) incidents.EvidenceView {
	v := incidents.EvidenceView{Frozen: frozen, CapturedAt: at}
	v.Diagnosis = d
	return v
}

func diagnosisHarness(t *testing.T, ev *fakeEvidence, wait time.Duration) (*harness, *recorder, DeliverArgs) {
	t.Helper()
	srv := newRecorder(t)
	h := newHarness(t, srv.Client())
	h.n.opts.Evidence, h.n.opts.DiagnosisWait = ev, wait
	ch := h.addChannel(t, ChannelWebhook, `{"url":"`+srv.URL+`/hook","secret":"whsec_0123456789abcdef"}`)
	h.store.incidents[testEventID] = incidentRow(ch)
	return h, srv, DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened, At: testNow}
}

func postedDiagnosis(t *testing.T, srv *recorder) string {
	t.Helper()
	reqs := srv.requests()
	if len(reqs) != 1 {
		t.Fatalf("requests = %d, want 1", len(reqs))
	}
	return string(reqs[0].Body)
}

// The opened notification waits for the first capture: the fan-out captures
// at once and the delivery carries the Diagnosis lines.
func TestOpenedNotificationCarriesTheFirstDiagnosis(t *testing.T) {
	ev := &fakeEvidence{firstCapture: viewWith(sampleDiagnosis, false, testNow)}
	h, srv, args := diagnosisHarness(t, ev, 2*time.Minute)
	n, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: testEventID, Notification: NotifyOpened, At: testNow})
	if err != nil || n != 1 {
		t.Fatalf("FanOut = %d, %v; want 1 delivery", n, err)
	}
	if ev.captureCount() != 1 {
		t.Errorf("captures = %d, want 1", ev.captureCount())
	}
	if _, err := h.n.Deliver(context.Background(), args); err != nil {
		t.Fatal(err)
	}
	body := postedDiagnosis(t, srv)
	for _, want := range []string{`"diagnosis"`, `"payments (INC-12)"`, `"payments/charge.py:88"`} {
		if !strings.Contains(body, want) {
			t.Errorf("payload lacks %s:\n%s", want, body)
		}
	}
}

// A capture that never finishes does not hold the notification past the wait.
func TestOpenedNotificationGoesOutWhenCaptureIsSlow(t *testing.T) {
	ev := &fakeEvidence{capture: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }}
	h, srv, args := diagnosisHarness(t, ev, 300*time.Millisecond)
	h.n.opts.Now = time.Now
	at := time.Now()
	notify := NotifyArgs{EventID: testEventID, Notification: NotifyOpened, At: at}
	args.At = at
	start := time.Now()
	for {
		n, err := h.n.FanOut(context.Background(), notify)
		var snooze *river.JobSnoozeError
		if errors.As(err, &snooze) {
			if time.Since(start) > 5*time.Second {
				t.Fatal("still waiting for the capture after 5s")
			}
			continue
		}
		if err != nil || n != 1 {
			t.Fatalf("FanOut = %d, %v; want 1 delivery", n, err)
		}
		break
	}
	if took := time.Since(start); took < 300*time.Millisecond {
		t.Errorf("sent after %v, before the wait ran out", took)
	}
	if _, err := h.n.Deliver(context.Background(), args); err != nil {
		t.Fatal(err)
	}
	if body := postedDiagnosis(t, srv); strings.Contains(body, `"diagnosis"`) {
		t.Errorf("payload carries a Diagnosis nothing captured:\n%s", body)
	}
}

// While the wait has not run out and the capture is not there yet, the
// fan-out snoozes instead of sending.
func TestOpenedFanOutSnoozesUntilTheCapture(t *testing.T) {
	ev := &fakeEvidence{capture: func(context.Context) error { return errors.New("clickhouse busy") }}
	h, _, _ := diagnosisHarness(t, ev, 2*time.Minute)
	n, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: testEventID, Notification: NotifyOpened, At: testNow})
	var snooze *river.JobSnoozeError
	if !errors.As(err, &snooze) || n != 0 {
		t.Fatalf("FanOut = %d, %v; want a snooze and no delivery", n, err)
	}
}

// Past the wait, the notification goes out without a Diagnosis.
func TestOpenedFanOutSendsPastTheWait(t *testing.T) {
	ev := &fakeEvidence{capture: func(context.Context) error { return errors.New("clickhouse busy") }}
	h, _, _ := diagnosisHarness(t, ev, 2*time.Minute)
	h.n.opts.Now = func() time.Time { return testNow.Add(3 * time.Minute) }
	n, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: testEventID, Notification: NotifyOpened, At: testNow})
	if err != nil || n != 1 {
		t.Fatalf("FanOut = %d, %v; want 1 delivery", n, err)
	}
}

// A refresh that changes the Diagnosis sends nothing: the opened notification
// reads the first version, and no job exists to notify a later one.
func TestDiagnosisRefreshSendsNothing(t *testing.T) {
	changed := *sampleDiagnosis
	changed.Origin = incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "ledger (INC-13)"}
	ev := &fakeEvidence{}
	ev.add(viewWith(sampleDiagnosis, false, testNow))
	h, srv, args := diagnosisHarness(t, ev, 2*time.Minute)
	ev.add(viewWith(&changed, false, testNow.Add(5*time.Minute)))
	if _, err := h.n.Deliver(context.Background(), args); err != nil {
		t.Fatal(err)
	}
	body := postedDiagnosis(t, srv)
	if !strings.Contains(body, "payments (INC-12)") || strings.Contains(body, "ledger") {
		t.Errorf("opened notification is not the first Diagnosis:\n%s", body)
	}
	if got := h.jobs.inserted(); len(got) != 0 {
		t.Errorf("a refresh enqueued %v", got)
	}
	if ev.captureCount() != 0 {
		t.Errorf("captures = %d; a captured Incident is not captured again for a notification", ev.captureCount())
	}
}

// The resolved notification carries the frozen Diagnosis, not the live one of
// before, and waits for the freeze.
func TestResolvedNotificationCarriesTheFrozenDiagnosis(t *testing.T) {
	frozen := *sampleDiagnosis
	frozen.Origin = incidents.DiagnosisAnswer{State: incidents.DiagnosisFound, Reason: "payments (INC-12), final"}
	ev := &fakeEvidence{firstCapture: viewWith(&frozen, true, testEnd.Add(time.Second))}
	ev.add(viewWith(sampleDiagnosis, false, testStart.Add(time.Minute)))
	h, srv, args := diagnosisHarness(t, ev, 2*time.Minute)
	ch := args.ChannelID
	h.store.incidents[testEventID] = resolvedRow(ch)
	args.Notification, args.At = NotifyResolved, testEnd

	n, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: testEventID, Notification: NotifyResolved, At: testEnd})
	if err != nil || n != 1 {
		t.Fatalf("FanOut = %d, %v; want 1 delivery", n, err)
	}
	if _, err := h.n.Deliver(context.Background(), args); err != nil {
		t.Fatal(err)
	}
	if body := postedDiagnosis(t, srv); !strings.Contains(body, "payments (INC-12), final") {
		t.Errorf("resolved notification lacks the frozen Diagnosis:\n%s", body)
	}
}

// Each channel shows the lines and omits Not known answers.
func TestChannelsRenderDiagnosisLines(t *testing.T) {
	n := sampleNotification(NotifyOpened, testNow)
	n.Incident.Diagnosis = sampleDiagnosis
	const origin, code, notKnown = "Likely origin: payments (INC-12)", "Code: payments/charge.py:88", "Suspect deploy"

	slack, err := n.SlackPayload()
	if err != nil {
		t.Fatal(err)
	}
	teams, err := n.TeamsPayload()
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"slack": string(slack), "teams": string(teams)} {
		for _, want := range []string{origin, code} {
			if !strings.Contains(body, want) {
				t.Errorf("%s lacks %q:\n%s", name, want, body)
			}
		}
		if strings.Contains(body, notKnown) {
			t.Errorf("%s shows a Not known answer:\n%s", name, body)
		}
	}

	data := n.EmailData()
	lines, _ := data["diagnosis"].([]string)
	if len(lines) != 2 || lines[0] != origin || lines[1] != code {
		t.Errorf("email diagnosis = %q", lines)
	}
	r, err := email.DefaultRenderer(email.WithPublicUIURL(testUIURL))
	if err != nil {
		t.Fatal(err)
	}
	msg, err := r.Render(n.EmailTemplate(), "oncall@example.com", data)
	if err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{msg.Text, msg.HTML} {
		for _, want := range []string{origin, code} {
			if !strings.Contains(body, want) {
				t.Errorf("email lacks %q:\n%s", want, body)
			}
		}
		if strings.Contains(body, notKnown) {
			t.Errorf("email shows a Not known answer:\n%s", body)
		}
	}

	n.Incident.Diagnosis = nil
	if _, ok := n.EmailData()["diagnosis"]; ok {
		t.Error("email carries diagnosis lines without a Diagnosis")
	}
}

// The webhook payload carries the structured Diagnosis (golden).
func TestWebhookDiagnosisGolden(t *testing.T) {
	n := sampleNotification(NotifyOpened, testNow)
	n.Incident.Diagnosis = sampleDiagnosis
	raw, err := n.WebhookPayload()
	if err != nil {
		t.Fatal(err)
	}
	checkGolden(t, "webhook_opened_diagnosis_body.json", json.RawMessage(raw))
}
