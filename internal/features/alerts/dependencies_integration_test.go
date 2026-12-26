//go:build integration

package alerts_test

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// TestEvaluateDependencies seeds requests with dependency summaries in real
// ClickHouse and checks the dependency metrics over the minute rollup
// (api_deps_1m) and over the request rows (which must agree), with the
// endpoint, consumer and group filters, and that a window without a summary
// has no data instead of 0.
//
// In the 5-minute window, production gets 12 requests:
//
//	4  GET /orders for alice (partners): 3 SELECTs on postgresql/orders
//	   taking 30 ms together, and 1 POST to api.stripe.com taking 100 ms
//	   that failed
//	4  GET /orders for bob: 1 SELECT on postgresql/orders taking 10 ms and
//	   2 redis GETs taking 2 ms together
//	2  POST /pay for carol: 1 POST to api.stripe.com taking 200 ms
//	2  GET /health for bob: no dependency
//
// So 30 dependency calls, 4 of them failed; 160 ms of database time; and
// 18 request and dependency pairs: 4 of 30 ms, 4 of 100, 4 of 10, 4 of 2 and
// 2 of 200. Requests of staging, of another app and outside the window are
// noise. The environment "legacy" gets requests with no summary at all, as
// an SDK older than ADR 0012 sends them.
func TestEvaluateDependencies(t *testing.T) {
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
	other := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, 'backoffice', 'Backoffice')`, other, seed.ProjectID); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour + 30*time.Second)
	window := alerts.WindowAt(now, 300)
	at := window.Start.Add(time.Minute)

	sel := func(calls uint32, ms float64) pipeline.Dependency {
		return pipeline.Dependency{Kind: "db", System: "postgresql", Target: "orders", Operation: "SELECT", Calls: calls, TotalMs: ms, MaxMs: ms}
	}
	stripe := func(ms float64, errs uint32) pipeline.Dependency {
		return pipeline.Dependency{Kind: "http", System: "http", Target: "api.stripe.com", Operation: "POST", Calls: 1, TotalMs: ms, MaxMs: ms, Errors: errs}
	}
	redis := pipeline.Dependency{Kind: "cache", System: "redis", Operation: "GET", Calls: 2, TotalMs: 2, MaxMs: 1.5}
	var rows []pipeline.RequestRow
	add := func(app uuid.UUID, env string, ts time.Time, n int, method, path, consumer, group string, deps ...pipeline.Dependency) {
		for i := range n {
			rows = append(rows, pipeline.RequestRow{
				ProjectID: seed.ProjectID, AppID: app, Environment: env, Timestamp: ts.Add(time.Duration(i) * 20 * time.Second),
				Method: method, Path: path, RawPath: path, StatusCode: 200, ResponseTimeMs: 250,
				ConsumerID: consumer, ConsumerGroup: group, Sampled: i%2 == 0, Deps: deps,
			})
		}
	}
	seedEnv := func(app uuid.UUID, env string, ts time.Time) {
		add(app, env, ts, 4, "GET", "/orders", "alice", "partners", sel(3, 30), stripe(100, 1))
		add(app, env, ts, 4, "GET", "/orders", "bob", "", sel(1, 10), redis)
		add(app, env, ts, 2, "POST", "/pay", "carol", "", stripe(200, 0))
		add(app, env, ts, 2, "GET", "/health", "bob", "")
	}
	seedEnv(seed.AppID, "production", at)
	seedEnv(seed.AppID, "staging", at)
	seedEnv(other, "production", at)
	seedEnv(seed.AppID, "production", window.Start.Add(-2*time.Minute)) // every request of it before the window
	seedEnv(seed.AppID, "production", window.End)
	add(seed.AppID, "legacy", at, 5, "GET", "/orders", "alice", "partners")
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}

	ev := alerts.NewEvaluator(conn, pool, logger, prometheus.NewRegistry())
	rule := func(m alerts.Metric, env string, f alerts.Filters) alerts.Rule {
		return alerts.Rule{ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: env,
			Metric: m, Condition: alerts.ConditionGT, Threshold: 0, WindowS: 300, Filters: f}
	}
	eval := func(t *testing.T, r alerts.Rule, at time.Time) alerts.Result {
		t.Helper()
		res, err := ev.Evaluate(ctx, r, at)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	type want struct {
		lo, hi float64 // the value's range (a t-digest percentile is approximate)
		n      uint64  // what the value is over
	}
	exact := func(v float64, n uint64) *want { return &want{v - 1e-9, v + 1e-9, n} }
	cases := []struct {
		name string
		m    alerts.Metric
		f    alerts.Filters
		want *want // nil: no data
	}{
		{"error rate", alerts.MetricDependencyErrorRate, alerts.Filters{}, exact(4.0/30, 30)},
		{"error rate of GET /orders", alerts.MetricDependencyErrorRate, alerts.Filters{Endpoint: "GET /orders"}, exact(4.0/28, 28)},
		{"error rate of /pay", alerts.MetricDependencyErrorRate, alerts.Filters{Endpoint: "/pay"}, exact(0, 2)},
		{"error rate of an endpoint without dependencies is no data", alerts.MetricDependencyErrorRate, alerts.Filters{Endpoint: "/health"}, nil},
		{"error rate of alice", alerts.MetricDependencyErrorRate, alerts.Filters{Consumer: "alice"}, exact(0.25, 16)},
		{"error rate of bob", alerts.MetricDependencyErrorRate, alerts.Filters{Consumer: "bob"}, exact(0, 12)},
		{"error rate of partners", alerts.MetricDependencyErrorRate, alerts.Filters{Group: "partners"}, exact(0.25, 16)},

		{"db time per request", alerts.MetricDBTimePerRequest, alerts.Filters{}, exact(160.0/12, 12)},
		{"db time per request of GET /orders", alerts.MetricDBTimePerRequest, alerts.Filters{Endpoint: "GET /orders"}, exact(20, 8)},
		{"db time of an endpoint that calls no database is 0", alerts.MetricDBTimePerRequest, alerts.Filters{Endpoint: "POST /pay"}, exact(0, 2)},
		{"db time of an endpoint without a summary is no data", alerts.MetricDBTimePerRequest, alerts.Filters{Endpoint: "/health"}, nil},
		{"db time per request of alice", alerts.MetricDBTimePerRequest, alerts.Filters{Consumer: "alice"}, exact(30, 4)},
		// bob's 6 requests: 4 with 10 ms of database time, 2 /health without.
		{"db time per request of bob", alerts.MetricDBTimePerRequest, alerts.Filters{Consumer: "bob"}, exact(40.0/6, 6)},
		{"db time per request of carol", alerts.MetricDBTimePerRequest, alerts.Filters{Consumer: "carol"}, exact(0, 2)},

		{"p95", alerts.MetricDependencyP95, alerts.Filters{}, &want{100, 200, 18}},
		{"p95 of GET /orders", alerts.MetricDependencyP95, alerts.Filters{Endpoint: "GET /orders"}, &want{85, 115, 16}},
		{"p95 of /pay", alerts.MetricDependencyP95, alerts.Filters{Endpoint: "/pay"}, &want{185, 215, 2}},
		{"p95 of an endpoint without dependencies is no data", alerts.MetricDependencyP95, alerts.Filters{Endpoint: "/health"}, nil},
		{"p95 of bob", alerts.MetricDependencyP95, alerts.Filters{Consumer: "bob"}, &want{8, 12, 8}},
		{"p95 of partners", alerts.MetricDependencyP95, alerts.Filters{Group: "partners"}, &want{85, 115, 8}},
	}
	for _, raw := range []bool{false, true} {
		alerts.SetForceRawDeps(raw)
		for _, tt := range cases {
			t.Run(map[bool]string{false: "rollup/", true: "raw/"}[raw]+tt.name, func(t *testing.T) {
				res := eval(t, rule(tt.m, "production", tt.f), now)
				if res.Window != window {
					t.Errorf("window = %v, want %v", res.Window, window)
				}
				if tt.want == nil {
					if res.Value != nil || res.Breached {
						t.Fatalf("value %v breached %v, want no data", deref(res.Value), res.Breached)
					}
					return
				}
				if res.Value == nil {
					t.Fatalf("no data (over %d)", res.Requests)
				}
				if math.IsNaN(*res.Value) || *res.Value < tt.want.lo || *res.Value > tt.want.hi || res.Requests != tt.want.n {
					t.Fatalf("value %v over %d, want %v to %v over %d", *res.Value, res.Requests, tt.want.lo, tt.want.hi, tt.want.n)
				}
				if res.Breached != (*res.Value > 0) {
					t.Errorf("breached = %v for value %v > 0", res.Breached, *res.Value)
				}
			})
		}

		// No data is never 0: a window without requests, and requests that
		// carried no dependency summary (>= 0 would breach on a 0).
		for _, m := range alerts.DependencyMetrics {
			for name, r := range map[string]struct {
				env string
				at  time.Time
			}{"quiet window": {"production", now.Add(-72 * time.Hour)}, "no summary": {"legacy", now}} {
				rl := rule(m, r.env, alerts.Filters{})
				rl.Condition = alerts.ConditionGTE
				if res := eval(t, rl, r.at); res.Value != nil || res.Breached {
					t.Errorf("raw %v, %s, %s: value %v breached %v, want no data", raw, m, name, deref(res.Value), res.Breached)
				}
				rl.Filters = alerts.Filters{Consumer: "alice"}
				if res := eval(t, rl, r.at); res.Value != nil || res.Breached {
					t.Errorf("raw %v, %s, %s of alice: value %v breached %v, want no data", raw, m, name, deref(res.Value), res.Breached)
				}
			}
		}
	}
	alerts.SetForceRawDeps(false)

	// alert_rules accepts the metrics (the CHECK of migration 00072) and
	// the job records their state.
	q := db.New(pool)
	ids := map[alerts.Metric]uuid.UUID{}
	for _, m := range alerts.DependencyMetrics {
		r, err := q.CreateAlertRule(ctx, db.CreateAlertRuleParams{
			ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Name: string(m),
			Metric: string(m), Condition: "gt", Threshold: 0.1, WindowS: 300, EveryS: ptr(int32(60)),
			Filters: []byte(`{"endpoint":"GET /orders"}`), ChannelIds: []uuid.UUID{}, Enabled: true,
		})
		if err != nil {
			t.Fatalf("create %s rule: %v", m, err)
		}
		ids[m] = r.ID
	}
	if n, err := ev.RunDue(ctx, now); err != nil || n != len(ids) {
		t.Fatalf("RunDue = %d, %v; want %d rules", n, err, len(ids))
	}
	s, err := q.GetAlertRuleState(ctx, ids[alerts.MetricDBTimePerRequest])
	if err != nil || s.Value == nil || math.Abs(*s.Value-20) > 1e-9 || s.Requests != 8 || !s.Breached {
		t.Errorf("db time state = %+v (value %v), %v", s, deref(s.Value), err)
	}
	s, err = q.GetAlertRuleState(ctx, ids[alerts.MetricDependencyErrorRate])
	if err != nil || s.Value == nil || math.Abs(*s.Value-4.0/28) > 1e-9 || s.Requests != 28 || !s.Breached {
		t.Errorf("error rate state = %+v (value %v), %v", s, deref(s.Value), err)
	}
}
