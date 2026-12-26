//go:build integration

package alerts

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// clientBurstScenario is a 2% 4xx Baseline over 26 hours and a jump to 3.75%
// (15 of 400 requests a minute) for 6 minutes: 1.875x the Baseline, so it is a
// burst at High (1.5x) and not at Medium (2x) or Low (3x).
func clientBurstScenario(t *testing.T) *detectorEnv {
	e := newDetectorEnv(t)
	e.steady(-26*60, 0, "GET /orders", 1)
	var burst []pipeline.RequestRow
	for m := 0; m < 6; m++ {
		burst = append(burst, e.requestRows(e.minute(m), "GET /orders", 400, 15, 0)...)
	}
	e.insert(burst)
	return e
}

func (e *detectorEnv) setSensitivity(detector string, s string) {
	e.t.Helper()
	if _, err := e.q.UpsertDetectorSetting(context.Background(), db.UpsertDetectorSettingParams{
		ProjectID: e.seed.ProjectID, Detector: detector, Enabled: true, Sensitivity: s,
	}); err != nil {
		e.t.Fatal(err)
	}
}

func (e *detectorEnv) setAppSensitivity(detector string, s string) {
	e.t.Helper()
	if _, err := e.q.UpsertDetectorAppSetting(context.Background(), db.UpsertDetectorAppSettingParams{
		ProjectID: e.seed.ProjectID, Detector: detector, AppID: e.seed.AppID, Sensitivity: &s,
	}); err != nil {
		e.t.Fatal(err)
	}
}

func (e *detectorEnv) runBurst() {
	for m := 1; m <= 6; m++ {
		e.run(m)
	}
}

// TestSensitivityDecidesTheSameScenario: the same traffic fires Client error
// burst at High Sensitivity and stays quiet at Low.
func TestSensitivityDecidesTheSameScenario(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		sensitivity string
		alerts      int
	}{{"high", 1}, {"medium", 0}, {"low", 0}} {
		t.Run(tt.sensitivity, func(t *testing.T) {
			e := clientBurstScenario(t)
			e.setSensitivity("client_error_burst", tt.sensitivity)
			e.runBurst()
			if n := e.detectorAlerts("client_error_burst"); n != tt.alerts {
				t.Fatalf("%d Client error burst alerts at %s Sensitivity, want %d", n, tt.sensitivity, tt.alerts)
			}
		})
	}
}

// TestAppOverrideWinsOverProject: an app's own Sensitivity beats the
// project's, both ways, and an app switched off is not evaluated.
func TestAppOverrideWinsOverProject(t *testing.T) {
	t.Parallel()
	t.Run("app High over project Low fires", func(t *testing.T) {
		e := clientBurstScenario(t)
		e.setSensitivity("client_error_burst", "low")
		e.setAppSensitivity("client_error_burst", "high")
		e.runBurst()
		if n := e.detectorAlerts("client_error_burst"); n != 1 {
			t.Fatalf("%d alerts, want 1", n)
		}
	})
	t.Run("app Low over project High stays quiet", func(t *testing.T) {
		e := clientBurstScenario(t)
		e.setSensitivity("client_error_burst", "high")
		e.setAppSensitivity("client_error_burst", "low")
		e.runBurst()
		if n := e.detectorAlerts("client_error_burst"); n != 0 {
			t.Fatalf("%d alerts, want 0", n)
		}
	})
	t.Run("app switched off stays quiet", func(t *testing.T) {
		e := clientBurstScenario(t)
		e.setSensitivity("client_error_burst", "high")
		off := false
		if _, err := e.q.UpsertDetectorAppSetting(context.Background(), db.UpsertDetectorAppSettingParams{
			ProjectID: e.seed.ProjectID, Detector: "client_error_burst", AppID: e.seed.AppID, Enabled: &off,
		}); err != nil {
			t.Fatal(err)
		}
		e.runBurst()
		if n := e.detectorAlerts("client_error_burst"); n != 0 {
			t.Fatalf("%d alerts, want 0", n)
		}
	})
}

// latencyScenario is a 120 ms p95 over 26 hours and 3 minutes at 190 ms: 1.58x
// the Baseline, so a regression at High (1.5x) and not at Medium (2x) or Low (3x).
func latencyScenario(t *testing.T) *detectorEnv {
	e := newDetectorEnv(t)
	e.latency(-26*60, 0, "GET /orders", 30, 120)
	e.latency(0, 4, "GET /orders", 30, 190)
	return e
}

// trafficScenario is 300 requests a minute for 26 hours and a drop to 40: 200
// of the 750 expected in the window (a discounted 1500), so a drop at High
// (under a third) and not at Medium (under a quarter) or Low (under a sixth).
func trafficScenario(t *testing.T) *detectorEnv {
	e := newDetectorEnv(t)
	e.rollup(-history, 0, 1, "GET /orders", 300)
	e.traffic(0, 14, "GET /orders", 40, 0)
	return e
}

// TestSensitivityDecidesLatencyAndTraffic: Latency regression and Traffic drop
// follow the project's Sensitivity and an app's own override.
func TestSensitivityDecidesLatencyAndTraffic(t *testing.T) {
	t.Parallel()
	for _, d := range []struct {
		detector string
		scenario func(*testing.T) *detectorEnv
		last     int
		// scopes is how many Alerts one breach raises: Traffic drop also
		// fires for the app's own traffic.
		scopes int
	}{
		{"latency_regression", latencyScenario, 4, 1},
		{"traffic_drop", trafficScenario, 12, 2},
	} {
		for _, tt := range []struct {
			project, app string
			alerts       int
		}{
			{"high", "", 1}, {"medium", "", 0}, {"low", "", 0},
			{"low", "high", 1}, {"high", "low", 0},
		} {
			t.Run(fmt.Sprintf("%s project %s app %q", d.detector, tt.project, tt.app), func(t *testing.T) {
				e := d.scenario(t)
				e.setSensitivity(d.detector, tt.project)
				if tt.app != "" {
					e.setAppSensitivity(d.detector, tt.app)
				}
				e.runUntil(d.last)
				if n := e.detectorAlerts(d.detector); n != tt.alerts*d.scopes {
					t.Fatalf("%d %s alerts, want %d", n, d.detector, tt.alerts*d.scopes)
				}
			})
		}
	}
}

func (e *detectorEnv) exclude(detector, kind, value string) {
	e.t.Helper()
	p := db.CreateDetectorExclusionParams{ID: uuid.New(), ProjectID: e.seed.ProjectID, Detector: detector, Kind: kind, Value: value}
	if kind == "app" {
		p.AppID = &e.seed.AppID
	}
	if _, err := e.q.CreateDetectorExclusion(context.Background(), p); err != nil {
		e.t.Fatal(err)
	}
}

// fingerprinted records, for each minute in [from, to), perMinute requests to
// the endpoint, failing of them with status, each carrying the response
// Fingerprint ingest gives it.
func (e *detectorEnv) fingerprinted(from, to int, endpoint string, perMinute, failing int, status uint16) {
	e.t.Helper()
	method, path, _ := strings.Cut(endpoint, " ")
	var rows []pipeline.RequestRow
	for m := from; m < to; m++ {
		for i := 0; i < perMinute; i++ {
			r := pipeline.RequestRow{
				ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
				Timestamp: e.minute(m).Add(time.Duration(i%50) * time.Second), Method: method, Path: path, RawPath: path,
				StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
			}
			if i < failing {
				r.StatusCode, r.Fingerprint, r.FingerprintVersion = status, fmt.Sprintf("response-%d", status), 1
			}
			rows = append(rows, r)
		}
	}
	e.insert(rows)
}

func (e *detectorEnv) runUntil(last int) {
	for m := 1; m <= last; m++ {
		e.run(m)
	}
}

// TestExclusionsKeepScopesOutOfADetector: an excluded app, endpoint or status
// code never contributes to Error burn, and an endpoint that is not excluded
// still does.
func TestExclusionsKeepScopesOutOfADetector(t *testing.T) {
	t.Parallel()
	t.Run("an excluded endpoint raises nothing, another still does", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.traffic(0, 10, "GET /orders", 100, 30)
		e.traffic(0, 10, "GET /checkout", 100, 30)
		e.exclude("error_burn", "endpoint", "GET /orders")
		e.runUntil(5)
		incs := e.incidents()
		if len(incs) != 1 || incs[0].Title != "Error burn · GET /checkout on Storefront · production" {
			t.Fatalf("incidents = %+v, want only GET /checkout", incs)
		}
	})
	t.Run("an excluded app raises nothing", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.traffic(0, 10, "GET /orders", 100, 30)
		e.exclude("error_burn", "app", "")
		e.runUntil(5)
		e.requireNoDetectorAlerts("excluded app")
	})
	t.Run("an excluded status code raises nothing", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.fingerprinted(0, 10, "GET /orders", 100, 30, 503)
		e.exclude("error_burn", "status_code", "503")
		e.runUntil(5)
		e.requireNoDetectorAlerts("excluded status code")
	})
	t.Run("a status code that is not excluded still counts", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.fingerprinted(0, 10, "GET /orders", 100, 30, 503)
		e.exclude("error_burn", "status_code", "502")
		e.runUntil(5)
		if n := e.detectorAlerts("error_burn"); n != 1 {
			t.Fatalf("%d alerts, want 1", n)
		}
	})
	t.Run("excluded endpoints do not feed the app-level view", func(t *testing.T) {
		e := newDetectorEnv(t)
		for i := 0; i < 40; i++ {
			endpoint := fmt.Sprintf("GET /bulk/%d", i)
			e.traffic(0, 10, endpoint, 1, 1)
			e.exclude("error_burn", "endpoint", endpoint)
		}
		e.runUntil(5)
		e.requireNoDetectorAlerts("every low-volume endpoint excluded")
	})
	t.Run("excluding a firing scope resolves its Alert", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.traffic(0, 20, "GET /orders", 100, 30)
		e.runUntil(5)
		if n := e.detectorAlerts("error_burn"); n != 1 {
			t.Fatalf("%d alerts before the Exclusion, want 1", n)
		}
		e.exclude("error_burn", "endpoint", "GET /orders")
		e.run(6)
		var open int
		if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM alert_events WHERE kind = 'detector' AND state = 'triggered'`).Scan(&open); err != nil || open != 0 {
			t.Fatalf("%d open alerts after the Exclusion, %v", open, err)
		}
	})
}

// TestClientBurstExclusions: an excluded status code leaves a burst of that
// status out of Client error burst.
func TestClientBurstExclusions(t *testing.T) {
	t.Parallel()
	e := clientBurstScenario(t)
	e.setSensitivity("client_error_burst", "high")
	e.exclude("client_error_burst", "status_code", "429")
	e.runBurst()
	if n := e.detectorAlerts("client_error_burst"); n != 0 {
		t.Fatalf("%d alerts for excluded 429s, want 0", n)
	}
}

func (e *detectorEnv) mute(detector string, rule *uuid.UUID, from, to time.Time) {
	e.t.Helper()
	p := db.CreateMuteParams{ID: uuid.New(), ProjectID: e.seed.ProjectID, RuleID: rule, StartsAt: from, EndsAt: to}
	if rule == nil {
		p.Detector = &detector
	}
	if _, err := e.q.CreateMute(context.Background(), p); err != nil {
		e.t.Fatal(err)
	}
}

func (e *detectorEnv) timelineKinds(inc db.Incident) []string {
	e.t.Helper()
	rows, err := e.q.ListIncidentTimeline(context.Background(), inc.ID)
	if err != nil {
		e.t.Fatal(err)
	}
	var kinds []string
	for _, r := range rows {
		kinds = append(kinds, r.Kind)
	}
	return kinds
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// TestMuteRecordsButDoesNotNotify: a breach during a Mute opens an Incident
// labelled muted with a "Mute active" Timeline entry and no delivery, its
// resolution is silent too, and once the Mute ends a new Incident notifies.
func TestMuteRecordsButDoesNotNotify(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.mute("error_burn", nil, e.minute(-5), e.minute(60))
	e.traffic(0, 10, "GET /orders", 100, 30)
	e.traffic(10, 90, "GET /orders", 100, 0)
	e.traffic(90, 100, "GET /orders", 100, 30)

	e.runUntil(60)
	incs := e.incidents()
	if len(incs) != 1 || !incs[0].Muted || incs[0].State != "resolved" {
		t.Fatalf("incidents = %+v, want one resolved muted Incident", incs)
	}
	if kinds := e.timelineKinds(incs[0]); !contains(kinds, string(incidents.TimelineMuteActive)) {
		t.Errorf("Timeline = %v, want a mute_active entry", kinds)
	}
	for i := range e.receivers {
		if got := e.webhookTypes(i); got != "" {
			t.Errorf("channel %d got %q during the Mute, want nothing", i, got)
		}
	}

	for m := 61; m <= 100; m++ {
		e.run(m)
	}
	incs = e.incidents()
	if len(incs) != 2 {
		t.Fatalf("%d incidents after the Mute ended, want 2", len(incs))
	}
	for _, inc := range incs {
		if inc.Muted != (inc.StartedAt.Before(e.minute(60))) {
			t.Errorf("incident %s started %v: muted = %v", inc.Title, inc.StartedAt, inc.Muted)
		}
	}
	for i := range e.receivers {
		if got := e.webhookTypes(i); got != "incident.opened" {
			t.Errorf("channel %d got %q after the Mute, want one incident.opened", i, got)
		}
	}
}

// TestMuteOnAnAlertRule: a Mute on a rule works like one on a Detector.
func TestMuteOnAnAlertRule(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	ctx := context.Background()
	every := int32(60)
	var channels []uuid.UUID
	if err := e.pool.QueryRow(ctx, `SELECT array_agg(id) FROM notification_channels WHERE project_id = $1`, e.seed.ProjectID).Scan(&channels); err != nil {
		t.Fatal(err)
	}
	row, err := e.q.CreateAlertRule(ctx, db.CreateAlertRuleParams{
		ID: uuid.New(), ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
		Name: "Checkout traffic", Metric: string(MetricTraffic), Condition: string(ConditionGT),
		Threshold: 0, WindowS: 60, EveryS: &every, Filters: []byte("{}"), ChannelIds: channels, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rule := Rule{
		ID: row.ID, ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
		Metric: MetricTraffic, Condition: ConditionGT, Threshold: 0, WindowS: 60,
	}
	e.mute("", &row.ID, e.minute(-5), e.minute(30))
	e.traffic(0, 1, "GET /orders", 10, 0)
	e.traffic(59, 60, "GET /orders", 10, 0)
	for m := 1; m <= 62; m++ {
		if _, _, err := e.evaluator.EvaluateAndRecord(ctx, rule, e.minute(m)); err != nil {
			t.Fatalf("minute %d: %v", m, err)
		}
		if _, err := e.evaluator.ResolveQuietIncidents(ctx, e.minute(m)); err != nil {
			t.Fatalf("minute %d: %v", m, err)
		}
		e.work()
	}
	incs := e.incidents()
	if len(incs) != 2 {
		t.Fatalf("%d incidents, want 2", len(incs))
	}
	for _, inc := range incs {
		if inc.Muted != inc.StartedAt.Before(e.minute(30)) {
			t.Errorf("incident started %v: muted = %v", inc.StartedAt, inc.Muted)
		}
	}
	if kinds := e.timelineKinds(incs[len(incs)-1]); !contains(kinds, string(incidents.TimelineMuteActive)) {
		t.Errorf("Timeline of the muted Incident = %v", kinds)
	}
	for i := range e.receivers {
		if got := e.webhookTypes(i); got != "incident.opened" {
			t.Errorf("channel %d got %q, want one incident.opened from after the Mute", i, got)
		}
	}
}

// TestMuteDoesNotChangeIssueCounts: a Mute on New Issue silences its
// notification only; the Issue and its occurrences are recorded as usual.
func TestMuteDoesNotChangeIssueCounts(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.mute("new_issue", nil, e.minute(-5), e.minute(60))
	e.exceptions(e.minute(0), 5)
	e.upkeep(3)
	for m := 3; m <= 6; m++ {
		e.run(m)
	}
	if incs := e.incidents(); len(incs) != 1 || !incs[0].Muted {
		t.Fatalf("incidents = %+v, want one muted", incs)
	}
	var issues int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM issues WHERE source = 'exception'`).Scan(&issues); err != nil || issues != 1 {
		t.Fatalf("%d Issues, %v; want 1", issues, err)
	}
	var occurrences uint64
	if err := e.conn.QueryRow(context.Background(), `SELECT sum(occurrences) FROM api_errors_1m WHERE source = 'exception'`).Scan(&occurrences); err != nil || occurrences != 5 {
		t.Fatalf("%d occurrences, %v; want 5", occurrences, err)
	}
	var counted int64
	if err := e.pool.QueryRow(context.Background(), `SELECT COALESCE(sum(occurrences), 0) FROM issue_environment_counts`).Scan(&counted); err != nil || counted != 5 {
		t.Fatalf("the Issue counts %d occurrences, %v; want 5 as without the Mute", counted, err)
	}
}
