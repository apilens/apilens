//go:build integration

package alerts

import (
	"context"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

const issueMessage = "KeyError: order 42 missing"

// exceptions records count exception logs of one defect at minute m, in the
// hour of the rollups that minute belongs to.
func (e *detectorEnv) exceptions(at time.Time, count int) {
	e.t.Helper()
	rows := make([]pipeline.LogRow, count)
	for i := range rows {
		rows[i] = pipeline.LogRow{
			ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(i%50) * time.Second), Level: "ERROR", Message: issueMessage,
			LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500,
			Fingerprint: fingerprint.OfLog(issueMessage, "", ""), FingerprintVersion: fingerprint.Version,
		}
	}
	if err := pipeline.ClickHouseInserters(e.conn).Logs(context.Background(), rows); err != nil {
		e.t.Fatal(err)
	}
}

// hourly records perHour exceptions in each of the hours [from, to) before the
// hour of minute 0.
func (e *detectorEnv) hourly(fromHoursAgo, toHoursAgo, perHour int) {
	e.t.Helper()
	for h := fromHoursAgo; h > toHoursAgo; h-- {
		e.exceptions(e.minute(0).Add(-time.Duration(h)*time.Hour), perHour)
	}
}

// upkeep creates the Issues of everything recorded so far, as the one-minute
// job does a few minutes later.
func (e *detectorEnv) upkeep(m int) {
	e.t.Helper()
	u := issues.New(e.pool, e.conn, testutil.Logger(e.t), issues.Options{Now: func() time.Time { return e.minute(m) }, Settle: time.Minute})
	if err := u.Run(context.Background()); err != nil {
		e.t.Fatal(err)
	}
}

func (e *detectorEnv) detectorAlerts(detector string) int {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM alert_events WHERE kind = 'detector' AND detector = $1`, detector).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

func (e *detectorEnv) requireNoDetectorAlerts(why string) {
	e.t.Helper()
	if n := e.alertCount(); n != 0 || len(e.incidents()) != 0 {
		e.t.Fatalf("%s: %d alerts and %d incidents, want none", why, n, len(e.incidents()))
	}
}

// TestNewIssueFiveOccurrencesRaiseOneAlertAndIncident: a new exception that
// occurs 5 times in one minute raises one Alert and one Incident titled after
// the Issue, and later runs raise nothing more.
func TestNewIssueFiveOccurrencesRaiseOneAlertAndIncident(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.exceptions(e.minute(0), 5)
	e.upkeep(3)
	for m := 3; m <= 6; m++ {
		e.run(m)
	}
	if n := e.detectorAlerts("new_issue"); n != 1 {
		t.Fatalf("%d new_issue alerts, want 1", n)
	}
	incs := e.incidents()
	if len(incs) != 1 {
		t.Fatalf("%d incidents, want 1", len(incs))
	}
	var title string
	if err := e.pool.QueryRow(context.Background(), `SELECT title FROM issues`).Scan(&title); err != nil {
		t.Fatal(err)
	}
	if want := title + " on Storefront · production"; incs[0].Title != want {
		t.Errorf("incident title = %q, want %q", incs[0].Title, want)
	}
}

func TestNewIssueThreeOccurrencesThenSilenceRaiseNothing(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.exceptions(e.minute(0), 3)
	e.upkeep(3)
	for m := 3; m <= 10; m++ {
		e.run(m)
	}
	e.requireNoDetectorAlerts("3 occurrences then silence")
}

func TestNewIssueOneOccurrenceAMinuteForTwoMinutesRaisesAnAlert(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.exceptions(e.minute(0), 1)
	e.exceptions(e.minute(1), 1)
	e.upkeep(4)
	e.run(4)
	if n := e.detectorAlerts("new_issue"); n != 1 {
		t.Fatalf("%d new_issue alerts, want 1", n)
	}
}

func TestIssueDetectorsSkipIgnoredIssues(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.exceptions(e.minute(0), 5)
	e.upkeep(3)
	if _, err := e.pool.Exec(context.Background(), `UPDATE issues SET status = 'ignored', ignored_at = now()`); err != nil {
		t.Fatal(err)
	}
	e.run(3)
	e.requireNoDetectorAlerts("ignored Issue")
}

// TestIssueEscalationSteadyIssueJumps: a steady 10 an hour for a week that
// jumps to 200 in an hour (limit 60) raises an escalation Alert.
func TestIssueEscalationSteadyIssueJumps(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.hourly(8*24, 0, 10)
	e.exceptions(e.minute(10), 200)
	e.upkeep(30)
	e.run(30)
	if n := e.detectorAlerts("issue_escalation"); n != 1 {
		t.Fatalf("%d issue_escalation alerts, want 1", n)
	}
	var value, baseline float64
	if err := e.pool.QueryRow(context.Background(), `SELECT value, baseline FROM alert_events WHERE detector = 'issue_escalation'`).Scan(&value, &baseline); err != nil {
		t.Fatal(err)
	}
	if value != 200 || baseline != 60 {
		t.Errorf("observed %v against limit %v, want 200 against 60", value, baseline)
	}
}

// TestIssueEscalationCronLikeIssueAtItsUsualBurst: an Issue that bursts to 100
// in one hour of each day and is quiet otherwise does not escalate when it
// bursts again.
func TestIssueEscalationCronLikeIssueAtItsUsualBurst(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	for day := 8; day >= 1; day-- {
		e.exceptions(e.minute(0).Add(-time.Duration(day)*24*time.Hour), 100)
	}
	e.exceptions(e.minute(10), 100)
	e.upkeep(30)
	e.run(30)
	if n := e.detectorAlerts("issue_escalation"); n != 0 {
		t.Fatalf("%d issue_escalation alerts for the usual burst, want 0", n)
	}
}

// TestIssueEscalationYoungIssue: an Issue under 7 days old is limited to 10
// times its maximum hour.
func TestIssueEscalationYoungIssue(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.hourly(3, 0, 5)
	e.exceptions(e.minute(10), 60)
	e.upkeep(30)
	e.run(30)
	if n := e.detectorAlerts("issue_escalation"); n != 1 {
		t.Fatalf("%d issue_escalation alerts, want 1", n)
	}
}

func TestIssueEscalationYoungIssueUnderItsLimit(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.hourly(3, 0, 5)
	e.exceptions(e.minute(10), 40)
	e.upkeep(30)
	e.run(30)
	if n := e.detectorAlerts("issue_escalation"); n != 0 {
		t.Fatalf("%d issue_escalation alerts under the limit, want 0", n)
	}
}

func TestIssueEscalationIgnoredIssue(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.hourly(3, 0, 5)
	e.exceptions(e.minute(10), 60)
	e.upkeep(30)
	if _, err := e.pool.Exec(context.Background(), `UPDATE issues SET status = 'ignored', ignored_at = now()`); err != nil {
		t.Fatal(err)
	}
	e.run(30)
	e.requireNoDetectorAlerts("ignored Issue")
}

// TestIssueEscalationLimitsAreRecomputedDaily: running every minute keeps the
// stored limit; it is recomputed once it is a day old.
func TestIssueEscalationLimitsAreRecomputedDaily(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.hourly(3, 0, 5)
	e.exceptions(e.minute(10), 20)
	e.upkeep(30)
	computed := func() time.Time {
		var at time.Time
		if err := e.pool.QueryRow(context.Background(), `SELECT computed_at FROM issue_escalation_limits`).Scan(&at); err != nil {
			e.t.Fatal(err)
		}
		return at
	}
	e.run(30)
	first := computed()
	if !first.Equal(e.minute(30)) {
		t.Fatalf("limit computed at %v, want %v", first, e.minute(30))
	}
	for m := 31; m <= 35; m++ {
		e.run(m)
	}
	if got := computed(); !got.Equal(first) {
		t.Errorf("limit recomputed at %v within the day, want it kept from %v", got, first)
	}
	if _, err := e.pool.Exec(context.Background(), `UPDATE issue_escalation_limits SET computed_at = computed_at - interval '25 hours'`); err != nil {
		t.Fatal(err)
	}
	e.run(36)
	if got := computed(); !got.Equal(e.minute(36)) {
		t.Errorf("stale limit recomputed at %v, want %v", got, e.minute(36))
	}
}

const diskFull = `{"message":"Insufficient disk space"}`

// TestNewIssueCoversResponseIssues: a response Issue (a 5xx, or a 4xx that
// reads like a server fault) is new like an exception.
func TestNewIssueCoversResponseIssues(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name   string
		status uint16
		body   string
	}{
		{"a server-caused 4xx", 412, diskFull},
		{"a 5xx", 503, `{"message":"upstream unavailable"}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			e := newDetectorEnv(t)
			e.clientErrors(0, 1, "POST /uploads", 100, 30, tt.status, tt.body)
			e.upkeepIssues(5)
			for m := 5; m <= 7; m++ {
				e.run(m)
			}
			if n := e.detectorAlerts("new_issue"); n != 1 {
				t.Fatalf("%d new_issue alerts, want 1", n)
			}
			var fp string
			if err := e.pool.QueryRow(context.Background(), `SELECT fingerprint FROM alert_events WHERE detector = 'new_issue'`).Scan(&fp); err != nil {
				t.Fatal(err)
			}
			if want := fingerprint.Response(tt.status, tt.body); fp != want {
				t.Errorf("alert fingerprint = %q, want the response Issue's %q", fp, want)
			}
		})
	}
}

// TestNewIssueSkipsResponseIssuesNobodyWants: an ordinary 401 has no Issue, a
// rejected server-caused one and an ignored 5xx are skipped.
func TestNewIssueSkipsResponseIssuesNobodyWants(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.clientErrors(0, 1, "POST /login", 100, 30, 401, `{"message":"invalid token"}`)
	e.clientErrors(0, 1, "POST /uploads", 100, 30, 412, diskFull)
	e.clientErrors(0, 1, "GET /orders", 100, 30, 503, `{"message":"upstream unavailable"}`)
	e.upkeepIssues(5)
	if _, err := e.pool.Exec(context.Background(), `UPDATE issues SET server_caused = 'rejected' WHERE status_code = 412`); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(context.Background(), `UPDATE issues SET status = 'ignored', ignored_at = now() WHERE status_code = 503`); err != nil {
		t.Fatal(err)
	}
	for m := 5; m <= 7; m++ {
		e.run(m)
	}
	if n := e.detectorAlerts("new_issue"); n != 0 {
		t.Fatalf("%d new_issue alerts, want none for a 401, a rejected 412 and an ignored 503", n)
	}
}

// TestIssueEscalationCoversResponseIssues: a server-caused response Issue that
// ran at 60 an hour for 3 hours and then 900 in the current hour (limit 600)
// escalates, unless a person rejected it.
func TestIssueEscalationCoversResponseIssues(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name     string
		rejected bool
		alerts   int
	}{{"escalates", false, 1}, {"rejected stays quiet", true, 0}} {
		t.Run(tt.name, func(t *testing.T) {
			e := newDetectorEnv(t)
			e.clientErrors(-180, 0, "POST /uploads", 100, 1, 412, diskFull)
			e.clientErrors(0, 30, "POST /uploads", 100, 30, 412, diskFull)
			e.upkeepIssues(30)
			if tt.rejected {
				if _, err := e.pool.Exec(context.Background(), `UPDATE issues SET server_caused = 'rejected'`); err != nil {
					t.Fatal(err)
				}
			}
			e.run(30)
			if n := e.detectorAlerts("issue_escalation"); n != tt.alerts {
				t.Fatalf("%d issue_escalation alerts, want %d", n, tt.alerts)
			}
		})
	}
}
