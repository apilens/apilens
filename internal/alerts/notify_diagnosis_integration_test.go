//go:build integration

package alerts

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/email"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/testutil"
)

// TestNotificationsCarryTheDiagnosis steps a rule through a breach and its
// recovery against real Postgres, River and ClickHouse with the real
// Capturer, and checks what a webhook receiver is sent.
func TestNotificationsCarryTheDiagnosis(t *testing.T) {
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
	receiver := newRecorder(t)
	channel := uuid.New()
	sealed, err := SealChannelConfig(sealer, channel, json.RawMessage(`{"url":"`+receiver.URL+`/hook","secret":"whsec_0123456789abcdef"}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := q.CreateNotificationChannel(ctx, db.CreateNotificationChannelParams{
		ID: channel, ProjectID: seed.ProjectID, Type: string(ChannelWebhook), Name: "hook", ConfigEnc: sealed,
	}); err != nil {
		t.Fatal(err)
	}

	t0 := time.Now().UTC().Truncate(time.Hour).Add(-3 * time.Hour)
	minute := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	clock := minute(0)
	capturer := incidents.NewCapturer(pool, incidents.NewReader(conn), logger, incidents.CaptureOptions{Now: func() time.Time { return clock }})
	notifier := NewNotifier(pool, jc, NotifierOptions{
		PublicUIURL: "https://app.example.com", Sealer: sealer, Poster: NewPoster(PosterOptions{Client: receiver.Client()}),
		Now: func() time.Time { return clock }, Evidence: capturer,
	}, logger, nil)

	every := int32(60)
	row, err := q.CreateAlertRule(ctx, db.CreateAlertRuleParams{
		ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
		Name: "Checkout traffic", Metric: string(MetricTraffic), Condition: string(ConditionGT),
		Threshold: 0, WindowS: 60, EveryS: &every, NotifyAfterS: 120, ResolveAfterS: 120,
		Filters: []byte("{}"), ChannelIds: []uuid.UUID{channel}, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rule := Rule{
		ID: row.ID, ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Metric: MetricTraffic,
		Condition: ConditionGT, Threshold: 0, WindowS: 60, NotifyAfterS: 120, ResolveAfterS: 120,
	}
	var requests []pipeline.RequestRow
	for m := 0; m < 4; m++ {
		requests = append(requests, pipeline.RequestRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: minute(m).Add(10 * time.Second),
			Method: "GET", Path: "/a", RawPath: "/a", StatusCode: 500, ResponseTimeMs: 10, Sampled: true,
		})
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, requests); err != nil {
		t.Fatal(err)
	}
	evaluator := NewEvaluator(conn, pool, logger, prometheus.NewRegistry()).WithNotifications(jc)

	// work runs the inserted jobs as River would, a snoozed notify job again.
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
				if kind == "alerts.notify" {
					var a NotifyArgs
					if err := json.Unmarshal(b, &a); err != nil {
						t.Fatal(err)
					}
					if _, err := notifier.FanOut(ctx, a); err != nil {
						t.Fatalf("fan out %s: %v", a.Notification, err)
					}
					continue
				}
				var a DeliverArgs
				if err := json.Unmarshal(b, &a); err != nil {
					t.Fatal(err)
				}
				if _, err := notifier.Deliver(ctx, a); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	step := func(from, to int) {
		t.Helper()
		for m := from; m <= to; m++ {
			clock = minute(m)
			if _, _, err := evaluator.EvaluateAndRecord(ctx, rule, minute(m)); err != nil {
				t.Fatalf("minute %d: %v", m, err)
			}
			if _, err := evaluator.ResolveQuietIncidents(ctx, minute(m)); err != nil {
				t.Fatalf("minute %d sweep: %v", m, err)
			}
			work()
		}
	}
	type payload struct {
		Type     string `json:"type"`
		Incident struct {
			Diagnosis *incidents.Diagnosis `json:"diagnosis"`
		} `json:"incident"`
	}
	received := func() []payload {
		t.Helper()
		var out []payload
		for _, r := range receiver.requests() {
			var p payload
			if err := json.Unmarshal(r.Body, &p); err != nil {
				t.Fatal(err)
			}
			out = append(out, p)
		}
		return out
	}

	// The breach triggers by minute 4: the opened notification waits for the
	// capture the fan-out runs itself, so it carries the Diagnosis.
	step(1, 4)
	got := received()
	if len(got) != 1 || got[0].Type != "incident.opened" {
		t.Fatalf("after the breach: %d deliveries, want one incident.opened", len(got))
	}
	d := got[0].Incident.Diagnosis
	if d == nil || d.Origin.State != incidents.DiagnosisFound || !strings.Contains(d.Origin.Reason, "Storefront") {
		t.Fatalf("opened Diagnosis = %+v, want the origin Storefront", d)
	}

	// A refresh that changes the Diagnosis sends nothing.
	if _, err := pool.Exec(ctx, `UPDATE apps SET name = 'storefront-renamed' WHERE id = $1`, seed.AppID); err != nil {
		t.Fatal(err)
	}
	clock = minute(9)
	if err := capturer.Run(ctx); err != nil {
		t.Fatal(err)
	}
	view, err := incidents.LoadEvidence(ctx, pool, mustIncidentID(t, ctx, pool, seed.ProjectID), 0)
	if err != nil || !strings.Contains(view.Diagnosis.Origin.Reason, "renamed") {
		t.Fatalf("refresh did not change the Diagnosis: %+v, %v", view.Diagnosis, err)
	}
	work()
	if n := len(receiver.requests()); n != 1 {
		t.Fatalf("a refresh sent %d notifications", n-1)
	}

	// Recovery: the resolved notification carries the frozen Diagnosis.
	step(5, 15)
	got = received()
	if len(got) != 2 || got[1].Type != "incident.resolved" {
		t.Fatalf("after recovery: %d deliveries, want opened then resolved", len(got))
	}
	d = got[1].Incident.Diagnosis
	if d == nil || !strings.Contains(d.Origin.Reason, "renamed") {
		t.Fatalf("resolved Diagnosis = %+v, want the frozen one (origin renamed)", d)
	}
	frozen, err := incidents.LoadEvidence(ctx, pool, mustIncidentID(t, ctx, pool, seed.ProjectID), 0)
	if err != nil || !frozen.Frozen {
		t.Fatalf("latest evidence frozen = %v, %v", frozen.Frozen, err)
	}
}

func mustIncidentID(t *testing.T, ctx context.Context, pool *pgxpool.Pool, project uuid.UUID) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT id FROM incidents WHERE project_id = $1 ORDER BY ref LIMIT 1`, project).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}
