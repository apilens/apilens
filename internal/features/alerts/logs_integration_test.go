//go:build integration

package alerts_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/features/alerts"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// TestEvaluateLogs seeds application logs in real ClickHouse and checks the
// log metrics count the logs at or above their level in the window, with the
// endpoint and consumer filters, a log stored before severity numbers by its
// level, and 0 (not no data) without such logs.
//
// In the window, production gets: 2 ERROR and 1 WARNING in POST /charge for
// alice, 1 CRITICAL with no severity number (an old row) outside a request,
// and 3 INFO. Staging, another app and logs outside the window are noise.
func TestEvaluateLogs(t *testing.T) {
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
	now := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour + 30*time.Second)
	window := alerts.WindowAt(now, 300)
	at := window.Start.Add(time.Minute)

	var rows []pipeline.LogRow
	add := func(app uuid.UUID, env string, ts time.Time, level string, sev uint8, method, path, consumer string) {
		rows = append(rows, pipeline.LogRow{ProjectID: seed.ProjectID, AppID: app, Environment: env, Timestamp: ts,
			Level: level, SeverityNumber: sev, Message: level, EndpointMethod: method, EndpointPath: path, ConsumerID: consumer})
	}
	seedEnv := func(app uuid.UUID, env string, ts time.Time) {
		add(app, env, ts, "ERROR", 17, "POST", "/charge", "alice")
		add(app, env, ts, "ERROR", 18, "POST", "/charge", "alice")
		add(app, env, ts, "WARNING", 13, "POST", "/charge", "alice")
		add(app, env, ts, "CRITICAL", 0, "", "", "")
		for range 3 {
			add(app, env, ts, "INFO", 9, "GET", "/orders", "bob")
		}
	}
	seedEnv(seed.AppID, "production", at)
	seedEnv(seed.AppID, "staging", at)
	seedEnv(uuid.New(), "production", at)
	seedEnv(seed.AppID, "production", window.Start.Add(-2*time.Minute))
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, rows); err != nil {
		t.Fatal(err)
	}

	ev := alerts.NewEvaluator(conn, pool, logger, prometheus.NewRegistry())
	cases := []struct {
		name  string
		m     alerts.Metric
		f     alerts.Filters
		value float64
		over  uint64
	}{
		{"errors", alerts.MetricLogErrors, alerts.Filters{}, 3, 7},
		{"warnings", alerts.MetricLogWarnings, alerts.Filters{}, 4, 7},
		{"errors of POST /charge", alerts.MetricLogErrors, alerts.Filters{Endpoint: "POST /charge"}, 2, 3},
		{"errors of bob", alerts.MetricLogErrors, alerts.Filters{Consumer: "bob"}, 0, 3},
	}
	for _, c := range cases {
		r := alerts.Rule{ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
			Metric: c.m, Condition: alerts.ConditionGT, Threshold: 0, WindowS: 300, Filters: c.f}
		res, err := ev.Evaluate(ctx, r, at)
		if err != nil {
			t.Fatal(err)
		}
		if res.Value == nil || *res.Value != c.value || res.Requests != c.over || res.Breached != (c.value > 0) {
			t.Errorf("%s: value %v over %d breached %v, want %v over %d", c.name, res.Value, res.Requests, res.Breached, c.value, c.over)
		}
	}
}
