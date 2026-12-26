package alerts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	idkeys "github.com/apilens/apilens/internal/controlplane/identity/keys"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/platform/email"
)

var update = flag.Bool("update", false, "rewrite testdata/notify from the current payloads")

const testUIURL = "https://app.example.com/"

var (
	testEventID   = uuid.MustParse("0b9c3a52-6a3e-4f0e-9d0b-6c2f1e7d8a41")
	testRuleID    = uuid.MustParse("5d1e0c44-2f6b-4a8e-b0a3-91c7e2d4f600")
	testProjectID = uuid.MustParse("7a2b9e10-4c3d-4e5f-8a6b-0c1d2e3f4a5b")
	testAppID     = uuid.MustParse("1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b")
	testStart     = time.Date(2026, 11, 4, 9, 30, 0, 0, time.UTC)
	testEnd       = time.Date(2026, 11, 4, 10, 5, 0, 0, time.UTC)
	// The clock webhook timestamps are signed with.
	testNow = time.Date(2026, 11, 4, 10, 6, 0, 0, time.UTC)
)

// incidentRow is the GetIncidentNotification row of the sample Incident,
// which the sample rule's channels are notified of.
func incidentRow(channels ...uuid.UUID) db.GetIncidentNotificationRow {
	return db.GetIncidentNotificationRow{
		ID: testEventID, ProjectID: testProjectID, Ref: 42, Title: "Checkout <5xx> rate & more on storefront · production",
		State: "open", Severity: "high", Environment: "production", AppIds: []uuid.UUID{testAppID},
		StartedAt: testStart, UpdatedAt: testStart, ProjectSlug: "shop", ChannelIds: channels,
		AffectedConsumers: new(int32(38)), AnonymousShare: new(0.25), EndpointCount: new(int32(4)), PeakFailingShare: new(0.41),
	}
}

// resolvedRow is incidentRow once it has resolved.
func resolvedRow(channels ...uuid.UUID) db.GetIncidentNotificationRow {
	row := incidentRow(channels...)
	end := testEnd
	row.State, row.ResolvedAt, row.UpdatedAt = "resolved", &end, end
	return row
}

func sampleAlerts() []db.ListIncidentAlertsRow {
	end := testEnd
	return []db.ListIncidentAlertsRow{{
		ID: uuid.MustParse("3c6f0a8e-9d2b-4c71-a5e4-7b1d2f903a66"), RuleID: &testRuleID, SourceName: "Checkout <5xx> rate & more",
		State: "resolved", Value: 0.125, StartedAt: testStart, EndedAt: &end, RuleAppID: &testAppID,
	}}
}

func sampleNotification(kind NotificationKind, asOf time.Time) Notification {
	return IncidentNotificationFromRow(kind, rowFor(kind), []db.ListAppNamesRow{{ID: testAppID, Name: "storefront"}}, sampleAlerts(), asOf, testUIURL)
}

func TestIncidentWebhookNamesTheAlertSourceKind(t *testing.T) {
	check, app := uuid.New(), uuid.New()
	alerts := []db.ListIncidentAlertsRow{
		{ID: uuid.New(), Kind: "health_check", HealthCheckID: &check, SourceName: "api.example.com/healthz", State: "triggered", StartedAt: testStart},
		{ID: uuid.New(), Kind: "uptime", MonitorAppID: &app, SourceName: "No heartbeats", State: "triggered", StartedAt: testStart},
	}
	n := IncidentNotificationFromRow(NotifyOpened, rowFor(NotifyOpened), nil, alerts, testStart, testUIURL)
	b, err := n.WebhookPayload()
	if err != nil {
		t.Fatal(err)
	}
	var body struct {
		Type   string `json:"type"`
		Alerts []struct {
			Source struct {
				Kind string `json:"kind"`
				ID   string `json:"id"`
			} `json:"source"`
		} `json:"alerts"`
	}
	if err := json.Unmarshal(b, &body); err != nil {
		t.Fatal(err)
	}
	if body.Type != "incident.opened" || len(body.Alerts) != 2 ||
		body.Alerts[0].Source.Kind != "health_check" || body.Alerts[0].Source.ID != check.String() ||
		body.Alerts[1].Source.Kind != "uptime" || body.Alerts[1].Source.ID != app.String() {
		t.Errorf("payload = %s", b)
	}
}

func TestIncidentNotificationText(t *testing.T) {
	opened := sampleNotification(NotifyOpened, testStart.Add(2*time.Minute))
	if got, want := opened.URL, "https://app.example.com/project/shop/incidents/42"; got != want {
		t.Errorf("URL = %s, want %s", got, want)
	}
	for _, c := range []struct {
		n              Notification
		title, summary string
	}{
		{opened, "INC-42 opened: Checkout <5xx> rate & more on storefront · production",
			"High severity in production on storefront. It has been open for 2 minutes."},
		{sampleNotification(NotifyResolved, testEnd), "INC-42 resolved: Checkout <5xx> rate & more on storefront · production",
			"High severity in production on storefront. It lasted 35 minutes."},
		{sampleNotification(NotifySeverityRaised, testStart.Add(2*time.Minute)), "INC-42 severity raised: Checkout <5xx> rate & more on storefront · production",
			"High severity in production on storefront. It has been open for 2 minutes."},
		{sampleNotification(NotifyReopened, testStart.Add(2*time.Minute)), "INC-42 reopened: Checkout <5xx> rate & more on storefront · production",
			"High severity in production on storefront. It reopened after it had resolved and has run for 2 minutes."},
	} {
		if got := c.n.Title(); got != c.title {
			t.Errorf("title = %q, want %q", got, c.title)
		}
		if got := c.n.Summary(); got != c.summary {
			t.Errorf("summary = %q, want %q", got, c.summary)
		}
	}
}

func TestIncidentNotificationImpact(t *testing.T) {
	impactFact := func(n Notification) string {
		for _, f := range n.facts() {
			if f.title == "Impact" {
				return f.value
			}
		}
		return ""
	}
	for _, kind := range incidentKinds {
		n := sampleNotification(kind, testEnd)
		if got, want := impactFact(n), "38 consumers · 4 endpoints · 41% failing"; got != want {
			t.Errorf("%s: Impact fact = %q, want %q", kind, got, want)
		}
		if got := n.EmailData()["impact"]; got != "38 consumers · 4 endpoints · 41% failing" {
			t.Errorf("%s: email impact = %v", kind, got)
		}
	}

	row := incidentRow()
	row.AffectedConsumers = nil
	n := IncidentNotificationFromRow(NotifyOpened, row, nil, nil, testStart, testUIURL)
	if got := impactFact(n); got != "" {
		t.Errorf("an Incident without a computed Impact shows %q", got)
	}
	if got := n.EmailData()["impact"]; got != "" {
		t.Errorf("email impact without a computed Impact = %v, want empty", got)
	}
}

func TestIncidentWebhookPayload(t *testing.T) {
	for _, c := range []struct {
		kind             NotificationKind
		asOf             time.Time
		eventType, state string
		resolved         bool
	}{
		{NotifyOpened, testStart.Add(2 * time.Minute), "incident.opened", "open", false},
		{NotifyResolved, testEnd, "incident.resolved", "resolved", true},
		{NotifyReopened, testStart.Add(2 * time.Minute), "incident.updated", "open", false},
		{NotifySeverityRaised, testStart.Add(2 * time.Minute), "incident.updated", "open", false},
	} {
		t.Run(string(c.kind), func(t *testing.T) {
			n := sampleNotification(c.kind, c.asOf)
			if got := n.WebhookEventType(); got != c.eventType {
				t.Errorf("event type = %s, want %s", got, c.eventType)
			}
			body, err := n.WebhookPayload()
			if err != nil {
				t.Fatal(err)
			}
			var got struct {
				Type     string           `json:"type"`
				Incident map[string]any   `json:"incident"`
				Alerts   []map[string]any `json:"alerts"`
				Project  string           `json:"project"`
			}
			if err := json.Unmarshal(body, &got); err != nil {
				t.Fatal(err)
			}
			if got.Type != c.eventType || got.Project != "shop" {
				t.Errorf("type %s project %s", got.Type, got.Project)
			}
			want := map[string]any{
				"id": testEventID.String(), "reference": "INC-42", "title": "Checkout <5xx> rate & more on storefront · production",
				"state": c.state, "severity": "high", "environment": "production",
				"started_at": "2026-11-04T09:30:00Z", "url": "https://app.example.com/project/shop/incidents/42",
			}
			for k, v := range want {
				if got.Incident[k] != v {
					t.Errorf("incident.%s = %v, want %v", k, got.Incident[k], v)
				}
			}
			if _, ok := got.Incident["updated_at"]; !ok {
				t.Error("incident.updated_at missing")
			}
			if resolved, ok := got.Incident["resolved_at"]; !ok || (resolved != nil) != c.resolved {
				t.Errorf("incident.resolved_at = %v (present %v), resolved = %v", resolved, ok, c.resolved)
			}
			apps, _ := got.Incident["apps"].([]any)
			if len(apps) != 1 || apps[0].(map[string]any)["name"] != "storefront" || apps[0].(map[string]any)["id"] != testAppID.String() {
				t.Errorf("incident.apps = %v", got.Incident["apps"])
			}
			if len(got.Alerts) != 1 {
				t.Fatalf("alerts = %v", got.Alerts)
			}
			a := got.Alerts[0]
			src, _ := a["source"].(map[string]any)
			if a["id"] != "3c6f0a8e-9d2b-4c71-a5e4-7b1d2f903a66" || a["state"] != "resolved" || a["value"] != 0.125 ||
				a["started_at"] != "2026-11-04T09:30:00Z" || a["ended_at"] != "2026-11-04T10:05:00Z" ||
				src["kind"] != "rule" || src["id"] != testRuleID.String() || src["name"] != "Checkout <5xx> rate & more" {
				t.Errorf("alert = %v", a)
			}
			if strings.Contains(string(body), "alert.") {
				t.Errorf("payload mentions an alert.* event: %s", body)
			}
		})
	}
}

// TestIncidentDeliveriesAreRecorded checks that every attempt, per channel,
// lands on the Incident's Timeline as sent or failed.
func TestIncidentDeliveriesAreRecorded(t *testing.T) {
	srv := newRecorder(t)
	h := newHarness(t, srv.Client())
	hook := h.addChannel(t, ChannelWebhook, `{"url":"`+srv.URL+`/hooks/apilens","secret":"whsec_0123456789abcdef"}`)
	mail := h.addChannel(t, ChannelEmail, `{"addresses":["oncall@example.com"]}`)
	h.store.incidents[testEventID] = incidentRow(hook, mail)
	deliver := func(ch uuid.UUID, attempt int) error {
		return h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened, At: testNow}, attempt)
	}

	srv.status = http.StatusBadGateway
	if err := deliver(hook, 1); err == nil {
		t.Fatal("a 502 was not an error")
	}
	srv.status = http.StatusOK
	if err := deliver(hook, 2); err != nil {
		t.Fatal(err)
	}
	if err := deliver(mail, 1); err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(h.store.timelineKinds(), ","), "notification_failed,notification_sent,notification_sent"; got != want {
		t.Fatalf("timeline = %s, want %s", got, want)
	}
	failed := h.store.timeline[0]
	if failed.IncidentID != testEventID || failed.ActorKind != "system" {
		t.Errorf("entry = %+v", failed)
	}
	var payload map[string]any
	if err := json.Unmarshal(failed.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload["channel_id"] != hook.String() || payload["channel_type"] != "webhook" || payload["notification"] != "opened" ||
		payload["error"] != "alerts: delivery failed: HTTP 502" {
		t.Errorf("payload = %v", payload)
	}
	if strings.Contains(string(failed.Payload), srv.URL) || strings.Contains(string(failed.Payload), "whsec_") {
		t.Errorf("payload carries the channel's URL or secret: %s", failed.Payload)
	}
}

func TestNotificationText(t *testing.T) {
	for _, c := range []struct {
		m    Metric
		v    float64
		want string
	}{
		{MetricTraffic, 1200, "1200"},
		{MetricErrors, 3, "3"},
		{MetricErrorRate, 0.5, "50%"},
		{MetricErrorRate, 0.00126, "0.13%"},
		{MetricServerErrors, 2, "2"},
		{MetricServerErrorRate, 0.125, "12.5%"},
		{MetricClientErrors, 7, "7"},
		{MetricClientErrorRate, 0.00126, "0.13%"},
		{MetricP95, 412.26, "412.3 ms"},
		{MetricApdex, 0.8, "0.80"},
		{MetricUniqueConsumers, 42, "42"},
		{MetricCPUPctOfLimit, 92.345, "92.3%"},
		{MetricMemoryPctOfLimit, 80, "80%"},
		{MetricCPUThrottledRatio, 0.25, "25%"},
		{MetricEventLoopP99, 120.04, "120 ms"},
		{MetricGCPausePct, 3.26, "3.3%"},
		{MetricOOMKills, 2, "2"},
		{MetricRestarts, 3, "3"},
	} {
		if got := FormatValue(c.m, &c.v); got != c.want {
			t.Errorf("FormatValue(%s, %v) = %s, want %s", c.m, c.v, got, c.want)
		}
	}
	if FormatValue(MetricP50, nil) != "no data" {
		t.Error("nil value")
	}
	for s, want := range map[int32]string{60: "1 minute", 300: "5 minutes", 3600: "1 hour", 7200: "2 hours", 90: "90 seconds"} {
		if got := FormatWindow(s); got != want {
			t.Errorf("FormatWindow(%d) = %s, want %s", s, got, want)
		}
	}
}

func TestParseChannelConfig(t *testing.T) {
	ok := map[ChannelType]string{
		ChannelEmail:   `{"addresses":["oncall@example.com","ops@example.com"]}`,
		ChannelSlack:   `{"webhook_url":"https://hooks.slack.com/services/T000/B000/XXXX"}`,
		ChannelTeams:   `{"webhook_url":"https://example.webhook.office.com/webhookb2/abc"}`,
		ChannelWebhook: `{"url":"https://hooks.example.com/apilens","secret":"0123456789abcdef"}`,
	}
	for typ, raw := range ok {
		if _, err := ParseChannelConfig(typ, json.RawMessage(raw)); err != nil {
			t.Errorf("%s: %v", typ, err)
		}
	}
	const secretish = "s3cr3t-token-value"
	bad := []struct {
		typ ChannelType
		raw string
	}{
		{ChannelEmail, `{"addresses":[]}`},
		{ChannelEmail, `{"addresses":["Ada <ada@example.com>"]}`},
		{ChannelEmail, `{"addresses":["` + secretish + `"]}`},
		{ChannelEmail, `{"to":["ada@example.com"]}`},
		{ChannelSlack, `{"webhook_url":"http://hooks.slack.com/services/` + secretish + `"}`},
		{ChannelSlack, `{"webhook_url":"https://user:` + secretish + `@hooks.slack.com/x"}`},
		{ChannelTeams, `{}`},
		{ChannelWebhook, `{"url":"https://hooks.example.com/x","secret":"short"}`},
		{ChannelWebhook, `{"url":"ftp://hooks.example.com/` + secretish + `","secret":"0123456789abcdef"}`},
		{ChannelWebhook, `"` + secretish + `"`},
		{"sms", `{}`},
	}
	for _, c := range bad {
		_, err := ParseChannelConfig(c.typ, json.RawMessage(c.raw))
		if !errors.Is(err, ErrInvalidChannelConfig) {
			t.Errorf("%s %s: err = %v, want ErrInvalidChannelConfig", c.typ, c.raw, err)
			continue
		}
		if strings.Contains(err.Error(), secretish) {
			t.Errorf("%s: error quotes the config: %v", c.typ, err)
		}
	}
}

// recorded is one captured HTTP request, as stored in testdata/notify.
type recorded struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	Body    json.RawMessage   `json:"body"`
}

// recorder is a TLS server that records every request and answers status.
type recorder struct {
	*httptest.Server
	mu     sync.Mutex
	reqs   []recorded
	raw    [][]byte
	hdrs   []http.Header
	status int
}

func newRecorder(t *testing.T) *recorder {
	t.Helper()
	r := &recorder{status: http.StatusOK}
	r.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		h := map[string]string{}
		for _, k := range []string{"Content-Type", "User-Agent", HeaderWebhookEvent, HeaderWebhookDelivery, HeaderWebhookTimestamp, HeaderWebhookSignature} {
			if v := req.Header.Get(k); v != "" {
				h[k] = v
			}
		}
		r.mu.Lock()
		r.reqs = append(r.reqs, recorded{Method: req.Method, Path: req.URL.Path, Headers: h, Body: body})
		r.raw = append(r.raw, body)
		r.hdrs = append(r.hdrs, req.Header.Clone())
		status := r.status
		r.mu.Unlock()
		w.WriteHeader(status)
		_, _ = w.Write([]byte("ok"))
	}))
	t.Cleanup(r.Close)
	return r
}

func (r *recorder) requests() []recorded {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]recorded(nil), r.reqs...)
}

// checkGolden compares v, as indented JSON, to testdata/notify/file.
func checkGolden(t *testing.T, file string, v any) {
	t.Helper()
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("testdata", "notify", file)
	if *update {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, b.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test ./internal/features/alerts -run Contract -update)", err)
	}
	if !bytes.Equal(b.Bytes(), want) {
		t.Errorf("%s differs from the recorded payload (run with -update and review the diff):\n%s", path, b.String())
	}
}

// fakeStore is an in-memory NotifyStore.
type fakeStore struct {
	mu        sync.Mutex
	incidents map[uuid.UUID]db.GetIncidentNotificationRow
	timeline  []db.AddIncidentTimelineEntryParams
	channels  map[uuid.UUID]db.NotificationChannel
	// unsubscribed are the "channel/address" pairs that opted out.
	unsubscribed map[string]bool
	err          error
}

func newFakeStore() *fakeStore {
	return &fakeStore{
		incidents: map[uuid.UUID]db.GetIncidentNotificationRow{},
		channels:  map[uuid.UUID]db.NotificationChannel{},
	}
}

func (s *fakeStore) GetIncidentNotification(_ context.Context, id uuid.UUID) (db.GetIncidentNotificationRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return db.GetIncidentNotificationRow{}, s.err
	}
	r, ok := s.incidents[id]
	if !ok {
		return r, pgx.ErrNoRows
	}
	return r, nil
}

func (s *fakeStore) ListIncidentAlerts(context.Context, *uuid.UUID) ([]db.ListIncidentAlertsRow, error) {
	return sampleAlerts(), nil
}

func (s *fakeStore) ListAppNames(context.Context, db.ListAppNamesParams) ([]db.ListAppNamesRow, error) {
	return []db.ListAppNamesRow{{ID: testAppID, Name: "storefront"}}, nil
}

func (s *fakeStore) AddIncidentTimelineEntry(_ context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.timeline = append(s.timeline, arg)
	return db.IncidentTimeline{}, nil
}

// timelineKinds are the kinds of the entries recorded on the Incident.
func (s *fakeStore) timelineKinds() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var kinds []string
	for _, e := range s.timeline {
		kinds = append(kinds, e.Kind)
	}
	return kinds
}

func (s *fakeStore) ListNotificationChannelsByIDs(_ context.Context, arg db.ListNotificationChannelsByIDsParams) ([]db.NotificationChannel, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []db.NotificationChannel
	for _, id := range arg.Ids {
		if c, ok := s.channels[id]; ok && c.ProjectID == arg.ProjectID {
			out = append(out, c)
		}
	}
	return out, nil
}

// UpsertEmailUnsubscribe answers a token made of the channel and address,
// so job args stay the same from run to run.
func (s *fakeStore) UpsertEmailUnsubscribe(_ context.Context, arg db.UpsertEmailUnsubscribeParams) (db.UpsertEmailUnsubscribeRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := arg.ChannelID.String() + "/" + strings.ToLower(arg.Address)
	row := db.UpsertEmailUnsubscribeRow{Token: "uns-" + key}
	if s.unsubscribed[key] {
		at := testNow
		row.UnsubscribedAt = &at
	}
	return row, s.err
}

func (s *fakeStore) GetNotificationChannel(_ context.Context, arg db.GetNotificationChannelParams) (db.NotificationChannel, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.channels[arg.ID]
	if !ok || c.ProjectID != arg.ProjectID {
		return c, pgx.ErrNoRows
	}
	return c, nil
}

// fakeJobs records inserted job args.
type fakeJobs struct {
	mu   sync.Mutex
	args []river.JobArgs
}

func (j *fakeJobs) InsertTx(_ context.Context, _ pgx.Tx, args river.JobArgs, _ *river.InsertOpts) (*rivertype.JobInsertResult, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.args = append(j.args, args)
	return &rivertype.JobInsertResult{Job: &rivertype.JobRow{}}, nil
}

func (j *fakeJobs) inserted() []river.JobArgs {
	j.mu.Lock()
	defer j.mu.Unlock()
	return append([]river.JobArgs(nil), j.args...)
}

// harness wires a Notifier over fakes.
type harness struct {
	store  *fakeStore
	jobs   *fakeJobs
	sealer *idkeys.Sealer
	logs   *bytes.Buffer
	n      *Notifier
}

func newHarness(t *testing.T, client *http.Client) *harness {
	t.Helper()
	h := &harness{store: newFakeStore(), jobs: &fakeJobs{}, sealer: testSealer(t), logs: &bytes.Buffer{}}
	logger := slog.New(slog.NewJSONHandler(h.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	h.n = newNotifier(h.store, h.jobs, func(_ context.Context, fn func(pgx.Tx, NotifyStore) error) error {
		return fn(nil, h.store)
	}, NotifierOptions{
		PublicUIURL: testUIURL, Sealer: h.sealer,
		Poster: NewPoster(PosterOptions{Client: client, Now: func() time.Time { return testNow }}),
		Now:    func() time.Time { return testNow },
	}, logger)
	return h
}

// addChannel stores a channel with config sealed as the API would.
func (h *harness) addChannel(t *testing.T, typ ChannelType, config string) uuid.UUID {
	t.Helper()
	id := uuid.NewSHA1(uuid.NameSpaceURL, []byte("channel/"+string(typ)))
	sealed, err := SealChannelConfig(h.sealer, id, json.RawMessage(config))
	if err != nil {
		t.Fatal(err)
	}
	h.store.channels[id] = db.NotificationChannel{ID: id, ProjectID: testProjectID, Type: string(typ), Name: string(typ), ConfigEnc: sealed}
	return id
}

// work runs one alerts.deliver job through its worker, as River would.
func (h *harness) work(args DeliverArgs, attempt int) error {
	return NewDeliverWorker(h.n).Work(context.Background(), &river.Job[DeliverArgs]{
		JobRow: &rivertype.JobRow{ID: 42, Attempt: attempt, MaxAttempts: 1 + NotifyMaxRetries}, Args: args,
	})
}

// incidentKinds are the notifications an Incident sends.
var incidentKinds = []NotificationKind{NotifyOpened, NotifyResolved, NotifyReopened}

// rowFor is the sample Incident as it is when kind is sent.
func rowFor(kind NotificationKind, channels ...uuid.UUID) db.GetIncidentNotificationRow {
	if kind == NotifyResolved {
		return resolvedRow(channels...)
	}
	return incidentRow(channels...)
}

// TestChannelContracts posts each kind of notification to each HTTP channel
// and compares the requests to the recorded payloads in testdata/notify.
func TestChannelContracts(t *testing.T) {
	for _, typ := range []ChannelType{ChannelSlack, ChannelTeams, ChannelWebhook} {
		for _, kind := range incidentKinds {
			t.Run(string(typ)+"_"+string(kind), func(t *testing.T) {
				srv := newRecorder(t)
				h := newHarness(t, srv.Client())
				const secret = "whsec_0123456789abcdef"
				var config string
				switch typ {
				case ChannelWebhook:
					config = `{"url":"` + srv.URL + `/hooks/apilens","secret":"` + secret + `"}`
				default:
					config = `{"webhook_url":"` + srv.URL + `/services/T000/B000/XXXX"}`
				}
				ch := h.addChannel(t, typ, config)
				h.store.incidents[testEventID] = rowFor(kind, ch)
				if err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: kind, At: testNow}, 1); err != nil {
					t.Fatal(err)
				}
				reqs := srv.requests()
				if len(reqs) != 1 {
					t.Fatalf("requests = %d, want 1", len(reqs))
				}
				if typ == ChannelWebhook {
					hdr := srv.hdrs[0]
					if err := VerifyWebhookSignature(secret, hdr.Get(HeaderWebhookTimestamp), hdr.Get(HeaderWebhookSignature), srv.raw[0], testNow, 5*time.Minute); err != nil {
						t.Errorf("signature: %v", err)
					}
					if err := VerifyWebhookSignature("whsec_another_secret_", hdr.Get(HeaderWebhookTimestamp), hdr.Get(HeaderWebhookSignature), srv.raw[0], testNow, 5*time.Minute); err == nil {
						t.Error("signature verified with the wrong secret")
					}
					if err := VerifyWebhookSignature(secret, hdr.Get(HeaderWebhookTimestamp), hdr.Get(HeaderWebhookSignature), srv.raw[0], testNow.Add(time.Hour), 5*time.Minute); err == nil {
						t.Error("stale timestamp verified")
					}
				}
				checkGolden(t, string(typ)+"_"+string(kind)+".json", reqs[0])
			})
		}
	}
}

// TestEmailContract delivers to an email channel: one email.send job per
// address, with data the built-in template renders.
func TestEmailContract(t *testing.T) {
	renderer, err := email.DefaultRenderer(email.WithPublicUIURL(testUIURL))
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range incidentKinds {
		t.Run(string(kind), func(t *testing.T) {
			h := newHarness(t, nil)
			ch := h.addChannel(t, ChannelEmail, `{"addresses":["oncall@example.com","ops@example.com"]}`)
			h.store.incidents[testEventID] = rowFor(kind, ch)
			if err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: kind, At: testNow}, 1); err != nil {
				t.Fatal(err)
			}
			jobs := h.jobs.inserted()
			if len(jobs) != 2 {
				t.Fatalf("jobs = %d, want 2", len(jobs))
			}
			for _, j := range jobs {
				a, ok := j.(email.SendArgs)
				if !ok {
					t.Fatalf("job %T, want email.SendArgs", j)
				}
				// Round-trip through JSON, as River stores it.
				b, _ := json.Marshal(a)
				var stored email.SendArgs
				if err := json.Unmarshal(b, &stored); err != nil {
					t.Fatal(err)
				}
				msg, err := renderer.Render(stored.Template, stored.To, stored.Data)
				if err != nil {
					t.Fatalf("render %s: %v", stored.Template, err)
				}
				if !strings.Contains(msg.Text, "https://app.example.com/project/shop/incidents/42") {
					t.Errorf("no incident link in:\n%s", msg.Text)
				}
			}
			checkGolden(t, "email_"+string(kind)+".json", jobs)
		})
	}
}

// TestDeliverSecretsNeverLogged fails deliveries every way and checks that
// neither logs, errors nor job args carry a channel's URL, secret or
// addresses.
func TestDeliverSecretsNeverLogged(t *testing.T) {
	const (
		token  = "T0SECRET/B0SECRET/xoxSECRETtoken"
		secret = "whsec_SECRETsigningkey"
	)
	secrets := []string{token, secret, "SECRET"}
	check := func(t *testing.T, h *harness, err error) {
		t.Helper()
		for _, s := range secrets {
			if err != nil && strings.Contains(err.Error(), s) {
				t.Errorf("error carries a secret: %v", err)
			}
			if strings.Contains(h.logs.String(), s) {
				t.Errorf("logs carry a secret:\n%s", h.logs.String())
			}
		}
	}

	t.Run("server errors are retried", func(t *testing.T) {
		srv := newRecorder(t)
		srv.status = http.StatusInternalServerError
		h := newHarness(t, srv.Client())
		ch := h.addChannel(t, ChannelSlack, `{"webhook_url":"`+srv.URL+`/services/`+token+`"}`)
		h.store.incidents[testEventID] = incidentRow(ch)
		err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}, 1)
		var de *DeliveryError
		var cancel *river.JobCancelError
		if !errors.As(err, &de) || de.Status != 500 || errors.As(err, &cancel) {
			t.Fatalf("err = %v, want a retryable HTTP 500", err)
		}
		check(t, h, err)
	})

	t.Run("client errors are dropped", func(t *testing.T) {
		srv := newRecorder(t)
		srv.status = http.StatusNotFound
		h := newHarness(t, srv.Client())
		ch := h.addChannel(t, ChannelWebhook, `{"url":"`+srv.URL+`/`+token+`","secret":"`+secret+`"}`)
		h.store.incidents[testEventID] = incidentRow(ch)
		err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}, 1)
		var cancel *river.JobCancelError
		if !errors.As(err, &cancel) {
			t.Fatalf("err = %v, want JobCancel", err)
		}
		check(t, h, err)
	})

	t.Run("connection failures", func(t *testing.T) {
		srv := newRecorder(t)
		url := srv.URL
		srv.Close()
		h := newHarness(t, srv.Client())
		ch := h.addChannel(t, ChannelTeams, `{"webhook_url":"`+url+`/webhookb2/`+token+`"}`)
		h.store.incidents[testEventID] = resolvedRow(ch)
		err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyResolved}, 1+NotifyMaxRetries)
		if err == nil {
			t.Fatal("delivered to a closed server")
		}
		check(t, h, err)
	})

	t.Run("non-public addresses are refused", func(t *testing.T) {
		srv := newRecorder(t)
		h := newHarness(t, nil) // the guarded default client
		ch := h.addChannel(t, ChannelSlack, `{"webhook_url":"`+srv.URL+`/services/`+token+`"}`)
		h.store.incidents[testEventID] = incidentRow(ch)
		err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}, 1)
		var cancel *river.JobCancelError
		if !errors.As(err, &cancel) || !strings.Contains(err.Error(), "not a public address") {
			t.Fatalf("err = %v, want a dropped delivery to a blocked address", err)
		}
		if n := len(srv.requests()); n != 0 {
			t.Errorf("requests = %d, want 0", n)
		}
		check(t, h, err)
	})

	t.Run("email addresses", func(t *testing.T) {
		h := newHarness(t, nil)
		ch := h.addChannel(t, ChannelEmail, `{"addresses":["SECRET@example.com"]}`)
		h.store.incidents[testEventID] = incidentRow(ch)
		if err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}, 1); err != nil {
			t.Fatal(err)
		}
		check(t, h, nil)
	})

	t.Run("unreadable config", func(t *testing.T) {
		h := newHarness(t, nil)
		ch := h.addChannel(t, ChannelSlack, `{"webhook_url":"`+"https://hooks.slack.com/services/"+token+`"}`)
		c := h.store.channels[ch]
		c.ConfigEnc[len(c.ConfigEnc)-1] ^= 1 // tampered
		h.store.incidents[testEventID] = incidentRow(ch)
		err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}, 1)
		var cancel *river.JobCancelError
		if !errors.As(err, &cancel) || !errors.Is(err, idkeys.ErrDecrypt) {
			t.Fatalf("err = %v, want a dropped ErrDecrypt", err)
		}
		check(t, h, err)
	})

	t.Run("job args carry ids only", func(t *testing.T) {
		b, err := json.Marshal(DeliverArgs{EventID: testEventID, ChannelID: testRuleID, Notification: NotifyOpened})
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		_ = json.Unmarshal(b, &m)
		if len(m) != 3 {
			t.Errorf("args = %s", b)
		}
	})
}

// An address that unsubscribed from a channel gets no more of its emails;
// the others get theirs with their own unsubscribe token.
func TestDeliverSkipsUnsubscribed(t *testing.T) {
	h := newHarness(t, nil)
	ch := h.addChannel(t, ChannelEmail, `{"addresses":["oncall@example.com","ops@example.com"]}`)
	h.store.incidents[testEventID] = incidentRow(ch)
	h.store.unsubscribed = map[string]bool{ch.String() + "/ops@example.com": true}
	if err := h.work(DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened, At: testNow}, 1); err != nil {
		t.Fatal(err)
	}
	jobs := h.jobs.inserted()
	if len(jobs) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs))
	}
	a := jobs[0].(email.SendArgs)
	if a.To != "oncall@example.com" || a.Data[email.UnsubscribeKey] != "uns-"+ch.String()+"/oncall@example.com" {
		t.Errorf("job = %+v", a)
	}
}

func TestDeliverSkipsWhatIsGone(t *testing.T) {
	h := newHarness(t, nil)
	ch := h.addChannel(t, ChannelEmail, `{"addresses":["oncall@example.com"]}`)
	other := uuid.New()
	// Event deleted with its rule.
	if sent, err := h.n.Deliver(context.Background(), DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}); sent || err != nil {
		t.Errorf("deleted event: %v %v", sent, err)
	}
	// Channel removed from the rule, or deleted.
	h.store.incidents[testEventID] = incidentRow(other)
	if sent, err := h.n.Deliver(context.Background(), DeliverArgs{EventID: testEventID, ChannelID: ch, Notification: NotifyOpened}); sent || err != nil {
		t.Errorf("removed channel: %v %v", sent, err)
	}
	if sent, err := h.n.Deliver(context.Background(), DeliverArgs{EventID: testEventID, ChannelID: other, Notification: NotifyOpened}); sent || err != nil {
		t.Errorf("deleted channel: %v %v", sent, err)
	}
	if n := len(h.jobs.inserted()); n != 0 {
		t.Errorf("jobs = %d, want 0", n)
	}
}

func TestFanOut(t *testing.T) {
	h := newHarness(t, nil)
	email := h.addChannel(t, ChannelEmail, `{"addresses":["oncall@example.com"]}`)
	slack := h.addChannel(t, ChannelSlack, `{"webhook_url":"https://hooks.slack.com/services/T/B/X"}`)
	deleted := uuid.New()
	h.store.incidents[testEventID] = resolvedRow(email, slack, deleted)
	n, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: testEventID, Notification: NotifyResolved})
	if err != nil || n != 2 {
		t.Fatalf("FanOut = %d, %v; want 2", n, err)
	}
	got := map[uuid.UUID]bool{}
	for _, j := range h.jobs.inserted() {
		a := j.(DeliverArgs)
		if a.EventID != testEventID || a.Notification != NotifyResolved {
			t.Errorf("args = %+v", a)
		}
		got[a.ChannelID] = true
	}
	if !got[email] || !got[slack] {
		t.Errorf("delivered to %v", got)
	}
	if n, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: uuid.New(), Notification: NotifyOpened}); n != 0 || err != nil {
		t.Errorf("deleted event: %d, %v", n, err)
	}
	var cancel *river.JobCancelError
	if _, err := h.n.FanOut(context.Background(), NotifyArgs{EventID: testEventID, Notification: "paged"}); !errors.As(err, &cancel) {
		t.Errorf("unknown kind: %v", err)
	}
}

func TestJobUniqueness(t *testing.T) {
	for _, opts := range []river.InsertOpts{NotifyArgs{}.InsertOpts(), DeliverArgs{}.InsertOpts()} {
		if !opts.UniqueOpts.ByArgs || opts.MaxAttempts != 1+NotifyMaxRetries {
			t.Errorf("opts = %+v", opts)
		}
	}
	a := DeliverArgs{EventID: testEventID, ChannelID: testRuleID, Notification: NotifyOpened}
	b := a
	b.Notification = NotifyResolved
	again := a
	if a.DeliveryID() != again.DeliveryID() || a.DeliveryID() == b.DeliveryID() {
		t.Error("delivery ids must be stable per event, channel and kind")
	}
	later := a
	later.At = testNow
	if later.DeliveryID() == a.DeliveryID() {
		t.Error("a later transition of the same Incident needs its own delivery id")
	}
}

func TestIncidentNotificationBreakdown(t *testing.T) {
	fact := func(n Notification, title string) string {
		for _, f := range n.facts() {
			if f.title == title {
				return f.value
			}
		}
		return ""
	}
	row := incidentRow()
	row.Breakdowns = []byte(`{"dimensions":[
		{"dimension":"status","values":[{"value":"429","label":"429","failures":20,"failure_share":1,"traffic_share":0.01,"lift":100,"highlighted":true}]},
		{"dimension":"consumer","values":[
			{"value":"c3","label":"Acme","failures":10,"failure_share":0.5,"traffic_share":0.1,"lift":5,"highlighted":true},
			{"value":"c7","label":"Globex","failures":10,"failure_share":0.5,"traffic_share":0.1,"lift":5,"highlighted":true}]}]}`)
	n := IncidentNotificationFromRow(NotifyOpened, row, nil, nil, testStart, testUIURL)
	if got, want := fact(n, "Throttled consumers"), "Acme, Globex"; got != want {
		t.Errorf("Throttled consumers fact = %q, want %q", got, want)
	}
	if got := fact(n, "Biggest change"); !strings.HasPrefix(got, "status code 429: 100% of failures") {
		t.Errorf("Biggest change fact = %q", got)
	}
	data := n.EmailData()
	if data["throttled"] != "Acme, Globex" || data["breakdown"] == "" {
		t.Errorf("email data = %v", data)
	}
	b, err := n.WebhookPayload()
	if err != nil || !strings.Contains(string(b), `"throttled":["Acme","Globex"]`) {
		t.Errorf("webhook payload = %s, %v", b, err)
	}

	none := IncidentNotificationFromRow(NotifyOpened, incidentRow(), nil, nil, testStart, testUIURL)
	if fact(none, "Biggest change") != "" || fact(none, "Throttled consumers") != "" || none.EmailData()["breakdown"] != "" {
		t.Error("an Incident without Breakdowns shows none")
	}
}
