//go:build integration

package alerts

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/testutil"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
)

// detectorEnv is a project with one app, two webhook channels, a River
// client for the notification jobs and an Evaluator with its Detectors on.
type detectorEnv struct {
	t         *testing.T
	pool      *pgxpool.Pool
	conn      driver.Conn
	q         *db.Queries
	seed      bootstrap.Result
	evaluator *Evaluator
	notifier  *Notifier
	jobs      *jobs.Client
	receivers []*recorder
	t0        time.Time
}

func newDetectorEnv(t *testing.T) *detectorEnv {
	t.Helper()
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	if _, err := pool.Exec(ctx, `UPDATE environments SET is_production = true WHERE project_id = $1 AND name = 'production'`, seed.ProjectID); err != nil {
		t.Fatal(err)
	}

	reg := jobs.NewRegistry()
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[NotifyArgs]) error { return nil }))
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[DeliverArgs]) error { return nil }))
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[email.SendArgs]) error { return nil }))
	jc, err := jobs.New(pool, config.JobsConfig{}, reg, time.Second, logger, prometheus.NewRegistry())
	if err != nil {
		t.Fatal(err)
	}
	sealer := testSealer(t)
	env := &detectorEnv{t: t, pool: pool, conn: conn, q: q, seed: seed, jobs: jc,
		t0: time.Now().UTC().Truncate(time.Hour).Add(-8 * time.Hour)}
	for i := 0; i < 2; i++ {
		srv := newRecorder(t)
		id := uuid.New()
		sealed, err := SealChannelConfig(sealer, id, json.RawMessage(`{"url":"`+srv.URL+`/hook","secret":"whsec_0123456789abcdef"}`))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := q.CreateNotificationChannel(ctx, db.CreateNotificationChannelParams{
			ID: id, ProjectID: seed.ProjectID, Type: string(ChannelWebhook), Name: fmt.Sprintf("hook %d", i), ConfigEnc: sealed,
		}); err != nil {
			t.Fatal(err)
		}
		env.receivers = append(env.receivers, srv)
	}
	env.notifier = NewNotifier(pool, jc, NotifierOptions{
		PublicUIURL: "https://app.example.com", Sealer: sealer,
		Poster: NewPoster(PosterOptions{Client: env.receivers[0].Client()}),
	}, logger, nil)
	env.evaluator = NewEvaluator(conn, pool, logger, prometheus.NewRegistry()).WithNotifications(jc).WithDetectors()
	return env
}

func (e *detectorEnv) minute(m int) time.Time { return e.t0.Add(time.Duration(m) * time.Minute) }

// traffic records, for each minute in [from, to), perMinute requests to the
// endpoint, failing of them with a 500.
func (e *detectorEnv) traffic(from, to int, endpoint string, perMinute, failing int) {
	e.t.Helper()
	method, path, _ := strings.Cut(endpoint, " ")
	var rows []pipeline.RequestRow
	for m := from; m < to; m++ {
		for i := 0; i < perMinute; i++ {
			status := 200
			if i < failing {
				status = 500
			}
			rows = append(rows, pipeline.RequestRow{
				ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
				Timestamp: e.minute(m).Add(time.Duration(i%50) * time.Second), Method: method, Path: path, RawPath: path,
				StatusCode: uint16(status), ResponseTimeMs: 10, Sampled: true,
			})
		}
	}
	if err := pipeline.ClickHouseInserters(e.conn).Requests(context.Background(), rows); err != nil {
		e.t.Fatal(err)
	}
}

func (e *detectorEnv) run(m int) {
	e.t.Helper()
	if err := e.evaluator.RunDetectors(context.Background(), e.minute(m)); err != nil {
		e.t.Fatalf("minute %d: %v", m, err)
	}
	if _, err := e.evaluator.ResolveQuietIncidents(context.Background(), e.minute(m)); err != nil {
		e.t.Fatalf("minute %d: %v", m, err)
	}
	e.work()
}

// work runs the notification jobs the engine inserted, as River would.
func (e *detectorEnv) work() {
	e.t.Helper()
	ctx := context.Background()
	for _, kind := range []string{"alerts.notify", "alerts.deliver"} {
		rows, err := e.pool.Query(ctx, `DELETE FROM river_job WHERE kind = $1 RETURNING args`, kind)
		if err != nil {
			e.t.Fatal(err)
		}
		var args [][]byte
		for rows.Next() {
			var b []byte
			if err := rows.Scan(&b); err != nil {
				e.t.Fatal(err)
			}
			args = append(args, b)
		}
		rows.Close()
		for _, b := range args {
			if kind == "alerts.notify" {
				var a NotifyArgs
				if err := json.Unmarshal(b, &a); err != nil {
					e.t.Fatal(err)
				}
				if _, err := e.notifier.FanOut(ctx, a); err != nil {
					e.t.Fatal(err)
				}
				continue
			}
			var a DeliverArgs
			if err := json.Unmarshal(b, &a); err != nil {
				e.t.Fatal(err)
			}
			if _, err := e.notifier.Deliver(ctx, a); err != nil {
				e.t.Fatal(err)
			}
		}
	}
}

func (e *detectorEnv) incidents() []db.Incident {
	e.t.Helper()
	rows, err := e.q.ListIncidents(context.Background(), db.ListIncidentsParams{ProjectID: e.seed.ProjectID, States: []string{}, RowLimit: 50})
	if err != nil {
		e.t.Fatal(err)
	}
	return rows
}

func (e *detectorEnv) alertCount() int {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM alert_events WHERE kind = 'detector'`).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

func (e *detectorEnv) webhookTypes(i int) string {
	e.t.Helper()
	var out []string
	for _, r := range e.receivers[i].requests() {
		var body struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(r.Body, &body); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, body.Type)
	}
	return strings.Join(out, ",")
}

// TestErrorBurnQuietTraffic: 0.1% 5xx for 6 hours burns the budget far slower
// than any factor allows and raises nothing.
func TestErrorBurnQuietTraffic(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	// 100 requests a minute, one failure every 10 minutes: 0.1%.
	for m := 0; m < 360; m += 10 {
		e.traffic(m, m+1, "GET /orders", 100, 1)
		e.traffic(m+1, m+10, "GET /orders", 100, 0)
	}
	for m := 300; m <= 360; m += 5 {
		e.run(m)
	}
	if n := e.alertCount(); n != 0 || len(e.incidents()) != 0 {
		t.Fatalf("%d alerts and %d incidents for 0.1%% failures", n, len(e.incidents()))
	}
}

// TestErrorBurnOpensNotifiesAndResolves: 30% 5xx on one endpoint opens one
// Incident named after the Detector and the endpoint within 5 minutes and
// notifies every project channel once. After the failures stop its Alert
// resolves when the scope is clear and the Incident 10 clean minutes later,
// and a replayed evaluation changes nothing.
func TestErrorBurnOpensNotifiesAndResolves(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.traffic(0, 10, "GET /orders", 100, 30)
	e.traffic(10, 70, "GET /orders", 100, 0)

	for m := 1; m <= 5; m++ {
		e.run(m)
	}
	incs := e.incidents()
	if len(incs) != 1 || incs[0].State != "open" {
		t.Fatalf("incidents after 5 minutes = %+v, want one open", incs)
	}
	if want := "Error burn · GET /orders on Storefront · production"; incs[0].Title != want {
		t.Errorf("title = %q, want %q", incs[0].Title, want)
	}
	for i := range e.receivers {
		if got := e.webhookTypes(i); got != "incident.opened" {
			t.Errorf("channel %d got %q, want one incident.opened", i, got)
		}
	}
	var detector, endpoint string
	var value, baseline float64
	if err := e.pool.QueryRow(context.Background(), `SELECT detector, endpoint, value, baseline FROM alert_events WHERE kind = 'detector'`).
		Scan(&detector, &endpoint, &value, &baseline); err != nil {
		t.Fatal(err)
	}
	if detector != "error_burn" || endpoint != "GET /orders" || value < 0.69 || value > 0.71 || baseline != 0.995 {
		t.Errorf("alert = %s %s observed %v target %v", detector, endpoint, value, baseline)
	}

	// Failures ended with minute 9. The 30-minute window burns above 6x
	// until minute 36 (4 failing minutes of 30 is 4%, 8x); at minute 37 it
	// holds 3 failing minutes (3%, exactly 6x) and the scope is clear, so it
	// Incident resolves 10 minutes later, at minute 47.
	for m := 6; m <= 46; m++ {
		e.run(m)
		if got := e.incidents()[0].State; got != "open" {
			t.Fatalf("minute %d: incident is %s, want open", m, got)
		}
	}
	e.run(47)
	e.run(47) // replay
	inc := e.incidents()[0]
	if inc.State != "resolved" || inc.ResolvedAt == nil || !inc.ResolvedAt.Equal(e.minute(47)) {
		t.Fatalf("incident = %s resolved at %v, want resolved at %v", inc.State, inc.ResolvedAt, e.minute(47))
	}
	var alertEnded time.Time
	if err := e.pool.QueryRow(context.Background(), `SELECT ended_at FROM alert_events WHERE kind = 'detector'`).Scan(&alertEnded); err != nil || !alertEnded.Equal(e.minute(37)) {
		t.Errorf("alert ended at %v, %v; want %v", alertEnded, err, e.minute(37))
	}
	if n := len(e.incidents()); n != 1 {
		t.Errorf("%d incidents after the replay", n)
	}
	for i := range e.receivers {
		if got := e.webhookTypes(i); got != "incident.opened,incident.resolved" {
			t.Errorf("channel %d got %q", i, got)
		}
	}
	var states int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM detector_state`).Scan(&states); err != nil || states != 0 {
		t.Errorf("detector_state rows = %d, %v; want none once ok", states, err)
	}
}

// TestErrorBurnLowVolume: 3 requests with 1 failure raise nothing; the same
// failures spread over many low-volume endpoints raise an app-level Alert.
func TestErrorBurnLowVolume(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.traffic(0, 1, "GET /rare", 3, 1)
	for m := 1; m <= 5; m++ {
		e.run(m)
	}
	if n := e.alertCount(); n != 0 {
		t.Fatalf("%d alerts for 3 requests with 1 failure", n)
	}

	// 40 endpoints, each 1 request a minute, 2 of every 3 failing: none has
	// 20 requests in 5 minutes, together they have 200 requests.
	for i := 0; i < 40; i++ {
		e.traffic(10, 20, fmt.Sprintf("GET /bulk/%d", i), 1, 1)
	}
	for m := 11; m <= 15; m++ {
		e.run(m)
	}
	incs := e.incidents()
	if len(incs) != 1 || incs[0].Title != "Error burn on Storefront · production" {
		t.Fatalf("incidents = %+v, want one app-level Error burn", incs)
	}
	var endpoint *string
	if err := e.pool.QueryRow(context.Background(), `SELECT endpoint FROM alert_events WHERE kind = 'detector'`).Scan(&endpoint); err != nil || endpoint != nil {
		t.Errorf("app-level alert endpoint = %v, %v; want NULL", endpoint, err)
	}
}

// TestErrorBurnNoDataIsNotClean: minutes without requests are not counted as
// zero failures, so a silent app keeps its Incident open.
func TestErrorBurnNoDataIsNotClean(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.traffic(0, 5, "GET /orders", 100, 30)
	for m := 1; m <= 5; m++ {
		e.run(m)
	}
	if len(e.incidents()) != 1 {
		t.Fatalf("incidents = %+v, want one", e.incidents())
	}
	for m := 6; m <= 60; m += 2 {
		e.run(m)
	}
	if got := e.incidents(); len(got) != 1 || got[0].State != "open" {
		t.Fatalf("incidents after an hour of silence = %+v, want one still open", got)
	}
}

// TestErrorBurnSwitches: with the Detectors switch off, or Error burn turned
// off for the project, nothing is evaluated and nothing is raised.
func TestErrorBurnSwitches(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	e := newDetectorEnv(t)
	e.traffic(0, 10, "GET /orders", 100, 30)

	switchedOff := NewEvaluator(e.conn, e.pool, testutil.Logger(t), prometheus.NewRegistry()) // no WithDetectors
	if _, err := switchedOff.RunDue(ctx, e.minute(5)); err != nil {
		t.Fatal(err)
	}
	if n := e.alertCount(); n != 0 {
		t.Fatalf("%d alerts with the Detectors switch off", n)
	}

	if _, err := e.q.UpsertDetectorSetting(ctx, db.UpsertDetectorSettingParams{ProjectID: e.seed.ProjectID, Detector: "error_burn", Enabled: false, Sensitivity: "medium"}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.evaluator.RunDue(ctx, e.minute(5)); err != nil {
		t.Fatal(err)
	}
	if n := e.alertCount(); n != 0 {
		t.Fatalf("%d alerts with Error burn turned off", n)
	}

	if _, err := e.q.UpsertDetectorSetting(ctx, db.UpsertDetectorSettingParams{ProjectID: e.seed.ProjectID, Detector: "error_burn", Enabled: true, Sensitivity: "medium"}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.evaluator.RunDue(ctx, e.minute(5)); err != nil {
		t.Fatal(err)
	}
	if n := e.alertCount(); n != 1 {
		t.Fatalf("%d alerts with Error burn on, want 1", n)
	}
}

// TestErrorBurnEvaluationCost200Endpoints measures what Error burn adds to an
// evaluation for an app with 200 endpoints and 6 hours of traffic.
func TestErrorBurnEvaluationCost200Endpoints(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	for i := 0; i < 200; i++ {
		e.traffic(0, 360, fmt.Sprintf("GET /api/v1/resource%d", i), 1, 0)
	}
	e.traffic(350, 360, "GET /api/v1/resource0", 30, 10)
	const runs = 5
	start := time.Now()
	for i := 0; i < runs; i++ {
		if err := e.evaluator.RunDetectors(context.Background(), e.minute(360+i)); err != nil {
			t.Fatal(err)
		}
	}
	each := time.Since(start) / runs
	t.Logf("Error burn evaluation, 200 endpoints, 6 h of traffic: %v per run", each)
	if each > 10*time.Second {
		t.Errorf("Error burn adds %v to each evaluation, want well under the one-minute cadence", each)
	}
}

// clientErrors records, for each minute in [from, to), perMinute requests to
// the endpoint, failing of them with the 4xx status and body, stamped with
// their Fingerprint as ingest does; the rest are 200s.
func (e *detectorEnv) clientErrors(from, to int, endpoint string, perMinute, failing int, status uint16, body string) {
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
				r.StatusCode, r.ResponsePayload = status, body
				r.Fingerprint, r.FingerprintVersion = fingerprint.Response(status, body), fingerprint.Version
			}
			rows = append(rows, r)
		}
	}
	if err := pipeline.ClickHouseInserters(e.conn).Requests(context.Background(), rows); err != nil {
		e.t.Fatal(err)
	}
}

// upkeepIssues runs the Issues upkeep as of minute m.
func (e *detectorEnv) upkeepIssues(m int) {
	e.t.Helper()
	u := issues.New(e.pool, e.conn, testutil.Logger(e.t), issues.Options{Now: func() time.Time { return e.minute(m) }, Settle: time.Minute})
	if err := u.Run(context.Background()); err != nil {
		e.t.Fatal(err)
	}
}

// TestServerCausedClientErrorsBurnTheErrorBudget: a burst of 412 "Insufficient
// disk space" is a suggested server-caused Issue and triggers Error burn; a
// burst of 401 "invalid token" raises no Issue and no Incident. Rejecting the
// Fingerprint stops it counting from the next evaluation.
func TestServerCausedClientErrorsBurnTheErrorBudget(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.clientErrors(0, 10, "POST /uploads", 100, 30, 412, `{"message":"Insufficient disk space"}`)
	e.clientErrors(0, 10, "POST /login", 100, 30, 401, `{"message":"invalid token"}`)
	e.upkeepIssues(11)
	for m := 1; m <= 5; m++ {
		e.run(m)
	}
	incs := e.incidents()
	if len(incs) != 1 || incs[0].Title != "Error burn · POST /uploads on Storefront · production" {
		t.Fatalf("incidents = %+v, want one Error burn on POST /uploads and none for the 401s", incs)
	}
	var n int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM issues WHERE source = 'response'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("response issues = %d, %v; want only the 412", n, err)
	}

	// A person rejects the Fingerprint: the next evaluation no longer counts it.
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO users (id, email) VALUES ($1, 'rev@example.com')`, uuid.New()); err != nil {
		t.Fatal(err)
	}
	var user uuid.UUID
	if err := e.pool.QueryRow(context.Background(), `SELECT id FROM users LIMIT 1`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	if _, err := issues.MarkServerCaused(context.Background(), e.pool, e.conn, e.seed.ProjectID, e.seed.AppID,
		fingerprint.Response(412, `{"message":"Insufficient disk space"}`), issues.Rejected, user, e.minute(5)); err != nil {
		t.Fatal(err)
	}
	e.clientErrors(10, 30, "POST /uploads", 100, 30, 412, `{"message":"Insufficient disk space"}`)
	for m := 6; m <= 30; m++ {
		e.run(m)
	}
	var open int
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM alert_events WHERE kind = 'detector' AND ended_at IS NULL`).Scan(&open); err != nil || open != 0 {
		t.Fatalf("%d detector alerts still open after the Fingerprint was rejected, %v", open, err)
	}
}
