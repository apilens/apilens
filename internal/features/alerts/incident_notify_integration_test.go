//go:build integration

package alerts

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIncidentNotificationsFollowTheEngine steps rules through a breach and
// its recovery against real Postgres, River and ClickHouse, and works the
// notification jobs the engine inserts against two recording webhook
// receivers. A rule evaluates once per simulated minute and waits 2 minutes
// before notifying and 2 before resolving; requests arrive in minutes 0-3 of
// each burst:
//
//	production: one burst, notified
//	staging:    a burst with the switch off (recorded, nothing sent), then a
//	            second burst after an admin turned the switch on (sent)
func TestIncidentNotificationsFollowTheEngine(t *testing.T) {
	t.Parallel()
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
	defer func() { _ = conn.Close() }()
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	if _, err := q.CreateEnvironment(ctx, db.CreateEnvironmentParams{ID: uuid.New(), ProjectID: seed.ProjectID, Name: "staging"}); err != nil {
		t.Fatal(err)
	}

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

	const secret = "whsec_0123456789abcdef"
	sealer := testSealer(t)
	receiverA, receiverB := newRecorder(t), newRecorder(t)
	var channelIDs []uuid.UUID
	for _, srv := range []*recorder{receiverA, receiverB} {
		id := uuid.New()
		sealed, err := SealChannelConfig(sealer, id, json.RawMessage(`{"url":"`+srv.URL+`/hook","secret":"`+secret+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := q.CreateNotificationChannel(ctx, db.CreateNotificationChannelParams{
			ID: id, ProjectID: seed.ProjectID, Type: string(ChannelWebhook), Name: "hook " + id.String(), ConfigEnc: sealed,
		}); err != nil {
			t.Fatal(err)
		}
		channelIDs = append(channelIDs, id)
	}
	notifier := NewNotifier(pool, jc, NotifierOptions{
		PublicUIURL: "https://app.example.com", Sealer: sealer,
		Poster: NewPoster(PosterOptions{Client: receiverA.Client()}),
	}, logger, nil)

	newRule := func(env string) Rule {
		every := int32(60)
		row, err := q.CreateAlertRule(ctx, db.CreateAlertRuleParams{
			ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: env,
			Name: "Checkout traffic " + env, Metric: string(MetricTraffic), Condition: string(ConditionGT),
			Threshold: 0, WindowS: 60, EveryS: &every, NotifyAfterS: 120, ResolveAfterS: 120,
			Filters: []byte("{}"), ChannelIds: channelIDs, Enabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		return Rule{
			ID: row.ID, ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: env, Metric: MetricTraffic,
			Condition: ConditionGT, Threshold: 0, WindowS: 60, NotifyAfterS: 120, ResolveAfterS: 120,
		}
	}
	production, staging := newRule("production"), newRule("staging")

	t0 := time.Now().UTC().Truncate(time.Hour).Add(-3 * time.Hour)
	minute := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	var requests []pipeline.RequestRow
	burst := func(env string, from int) {
		for m := from; m < from+4; m++ {
			requests = append(requests, pipeline.RequestRow{
				ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: env, Timestamp: minute(m).Add(10 * time.Second),
				Method: "GET", Path: "/a", RawPath: "/a", StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
			})
		}
	}
	burst("production", 0)
	burst("staging", 0)
	burst("staging", 50)
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, requests); err != nil {
		t.Fatal(err)
	}
	evaluator := NewEvaluator(conn, pool, logger, prometheus.NewRegistry()).WithNotifications(jc)

	// work runs the jobs the engine has inserted, as River would: notify jobs
	// fan out, deliver jobs send and are retried while they fail.
	var onRetry func()
	work := func() {
		t.Helper()
		for _, kind := range []string{"alerts.notify", "alerts.deliver"} {
			rows, err := pool.Query(ctx, `DELETE FROM river_job WHERE kind = $1 RETURNING args`, kind)
			if err != nil {
				t.Fatal(err)
			}
			var args [][]byte
			for rows.Next() {
				var b []byte
				if err := rows.Scan(&b); err != nil {
					t.Fatal(err)
				}
				args = append(args, b)
			}
			rows.Close()
			for _, b := range args {
				switch kind {
				case "alerts.notify":
					var a NotifyArgs
					if err := json.Unmarshal(b, &a); err != nil {
						t.Fatal(err)
					}
					if _, err := notifier.FanOut(ctx, a); err != nil {
						t.Fatal(err)
					}
				default:
					var a DeliverArgs
					if err := json.Unmarshal(b, &a); err != nil {
						t.Fatal(err)
					}
					for attempt := 1; attempt <= 1+NotifyMaxRetries; attempt++ {
						if _, err := notifier.Deliver(ctx, a); err == nil {
							break
						}
						if onRetry != nil {
							onRetry()
						}
					}
				}
			}
		}
	}
	step := func(rule Rule, from, to int) {
		t.Helper()
		for m := from; m <= to; m++ {
			if _, _, err := evaluator.EvaluateAndRecord(ctx, rule, minute(m)); err != nil {
				t.Fatalf("%s minute %d: %v", rule.Environment, m, err)
			}
			if _, err := evaluator.ResolveQuietIncidents(ctx, minute(m)); err != nil {
				t.Fatalf("%s minute %d sweep: %v", rule.Environment, m, err)
			}
			work()
		}
	}
	types := func(srv *recorder) []string {
		var out []string
		for _, r := range srv.requests() {
			var body struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(r.Body, &body); err != nil {
				t.Fatal(err)
			}
			out = append(out, body.Type)
		}
		return out
	}
	timelineKinds := func(ref int32) []string {
		t.Helper()
		inc, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: seed.ProjectID, Ref: ref})
		if err != nil {
			t.Fatal(err)
		}
		tl, err := q.ListIncidentTimeline(ctx, inc.ID)
		if err != nil {
			t.Fatal(err)
		}
		var kinds []string
		for _, e := range tl {
			kinds = append(kinds, e.Kind)
		}
		return kinds
	}

	// One breach of a production rule: exactly one "opened" per channel
	// once it triggers (minute 3), exactly one "resolved" once it recovers
	// (minute 15, ten minutes after the Alert cleared at 5). A flaky receiver fails the first attempt and is retried.
	receiverB.status = http.StatusInternalServerError
	step(production, 1, 2)
	if got := len(receiverA.requests()) + len(receiverB.requests()); got != 0 {
		t.Fatalf("%d deliveries before the notify delay passed", got)
	}
	onRetry = func() { // the receiver recovers after its first failed attempt
		receiverB.mu.Lock()
		receiverB.status = http.StatusOK
		receiverB.mu.Unlock()
	}
	step(production, 3, 4)
	for name, srv := range map[string]*recorder{"A": receiverA} {
		if got := types(srv); len(got) != 1 || got[0] != "incident.opened" {
			t.Errorf("receiver %s after the breach: %v, want one incident.opened", name, got)
		}
	}
	if got := types(receiverB); len(got) != 2 || got[0] != "incident.opened" || got[1] != "incident.opened" {
		t.Errorf("receiver B after the breach: %v, want a failed and a retried incident.opened", got)
	}
	step(production, 5, 15)
	if got := types(receiverA); strings.Join(got, ",") != "incident.opened,incident.resolved" {
		t.Errorf("receiver A: %v", got)
	}
	if got := types(receiverB); strings.Join(got, ",") != "incident.opened,incident.opened,incident.resolved" {
		t.Errorf("receiver B: %v", got)
	}
	// Replaying an evaluation changes nothing.
	step(production, 7, 7)
	if got := len(receiverA.requests()); got != 2 {
		t.Errorf("receiver A got %d deliveries after a replay, want 2", got)
	}
	want := "opened,alert_joined,notification_sent,notification_failed,notification_sent,alert_resolved,resolved,notification_sent,notification_sent"
	if got := strings.Join(timelineKinds(1), ","); !sameKinds(got, want) {
		t.Errorf("production timeline = %s, want the kinds of %s", got, want)
	}

	// Staging with its switch off: recorded, one "not notified" entry per
	// transition, nothing sent. The first rule's receivers keep their counts.
	sentBefore := len(receiverA.requests()) + len(receiverB.requests())
	step(staging, 1, 17)
	if got := len(receiverA.requests()) + len(receiverB.requests()); got != sentBefore {
		t.Errorf("staging with the switch off delivered %d notifications", got-sentBefore)
	}
	if got, want := strings.Join(timelineKinds(2), ","), "opened,alert_joined,not_notified,alert_resolved,resolved,not_notified"; got != want {
		t.Errorf("staging timeline = %s, want %s", got, want)
	}
	inc2, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: seed.ProjectID, Ref: 2})
	if err != nil {
		t.Fatal(err)
	}
	tl, _ := q.ListIncidentTimeline(ctx, inc2.ID)
	var reason map[string]string
	if err := json.Unmarshal(tl[2].Payload, &reason); err != nil || reason["reason"] != "non_production" || reason["notification"] != "opened" {
		t.Errorf("not_notified payload = %s, %v", tl[2].Payload, err)
	}

	// An admin turns the switch on: the next staging Incident is delivered.
	if _, err := pool.Exec(ctx, `UPDATE environments SET incident_notifications = true WHERE project_id = $1 AND name = 'staging'`, seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	step(staging, 18, 66)
	if got := types(receiverA); strings.Join(got, ",") != "incident.opened,incident.resolved,incident.opened,incident.resolved" {
		t.Errorf("receiver A after the switch went on: %v", got)
	}
}

// sameKinds reports whether got has the same kinds as want, ignoring the
// order of delivery entries (the channels deliver in no fixed order).
func sameKinds(got, want string) bool {
	count := func(s string) map[string]int {
		m := map[string]int{}
		for _, k := range strings.Split(s, ",") {
			m[k]++
		}
		return m
	}
	g, w := count(got), count(want)
	if len(g) != len(w) {
		return false
	}
	for k, n := range w {
		if g[k] != n {
			return false
		}
	}
	return true
}
