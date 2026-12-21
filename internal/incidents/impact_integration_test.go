//go:build integration

package incidents_test

import (
	"context"
	"fmt"
	"math"
	"slices"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

type impactFixture struct {
	ctx     context.Context
	pool    *pgxpool.Pool
	conn    driver.Conn
	seed    bootstrap.Result
	started time.Time
	now     time.Time
}

func newImpactFixture(t *testing.T) *impactFixture {
	t.Helper()
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, testutil.Logger(t)); err != nil {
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
	now := time.Now().UTC().Truncate(time.Minute)
	return &impactFixture{ctx: ctx, pool: pool, conn: conn, seed: seed, now: now, started: now.Add(-2 * time.Hour)}
}

func (f *impactFixture) request(at time.Time, method, path string, status uint16, ms float64, consumer string) pipeline.RequestRow {
	return pipeline.RequestRow{
		ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, Environment: "production", Timestamp: at,
		Method: method, Path: path, RawPath: path, StatusCode: status, ResponseTimeMs: ms,
		ConsumerID: consumer, ConsumerName: "name-" + consumer, Sampled: true,
	}
}

func (f *impactFixture) insert(t *testing.T, rows ...pipeline.RequestRow) {
	t.Helper()
	if err := pipeline.ClickHouseInserters(f.conn).Requests(f.ctx, rows); err != nil {
		t.Fatal(err)
	}
}

func (f *impactFixture) scope(to time.Time) incidents.Scope {
	return incidents.Scope{
		ProjectID: f.seed.ProjectID, Environment: "production", AppIDs: []uuid.UUID{f.seed.AppID},
		From: f.started, To: to, Failure: incidents.Failure{StatusFrom: 400},
	}
}

func (f *impactFixture) openIncident(t *testing.T, ruleMetric string, threshold float64) db.Incident {
	t.Helper()
	var inc db.Incident
	err := pgx.BeginFunc(f.ctx, f.pool, func(tx pgx.Tx) error {
		alert := insertAlert(t, f.ctx, tx)
		source := incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout errors"}
		if ruleMetric != "" {
			if _, err := tx.Exec(f.ctx, `INSERT INTO alert_rules (id, project_id, app_id, environment, name, metric, condition, threshold, window_s, every_s)
				VALUES ($1, $2, $3, 'production', 'Checkout errors', $4, 'gt', $5, 300, 60)`,
				source.ID, f.seed.ProjectID, f.seed.AppID, ruleMetric, threshold); err != nil {
				return err
			}
			if _, err := tx.Exec(f.ctx, `UPDATE alert_events SET rule_id = $2 WHERE id = $1`, alert, source.ID); err != nil {
				return err
			}
		}
		var err error
		inc, err = incidents.Open(f.ctx, db.New(tx), incidents.Alert{
			ID: alert, Source: source, ProjectID: f.seed.ProjectID, AppID: f.seed.AppID, AppName: "storefront",
			Environment: "production", StartedAt: f.started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return inc
}

type cachedImpact struct {
	Consumers *int32
	Anonymous *float64
	Endpoints *int32
	Peak      *float64
	Failures  *int64
	Trend     []int64
	At        *time.Time
	Final     bool
}

func (f *impactFixture) cached(t *testing.T, id uuid.UUID) cachedImpact {
	t.Helper()
	var c cachedImpact
	if err := f.pool.QueryRow(f.ctx, `SELECT affected_consumers, anonymous_share, endpoint_count, peak_failing_share, failures, failure_trend, impact_at, impact_final
		FROM incidents WHERE id = $1`, id).Scan(&c.Consumers, &c.Anonymous, &c.Endpoints, &c.Peak, &c.Failures, &c.Trend, &c.At, &c.Final); err != nil {
		t.Fatal(err)
	}
	return c
}

// TestImpactAffectedConsumers: three Consumers plus anonymous requests fail in
// the window, one Consumer only succeeds, and a failure outside the window or
// scope counts for nothing.
func TestImpactAffectedConsumers(t *testing.T) {
	f := newImpactFixture(t)
	at := func(m int) time.Time { return f.started.Add(time.Duration(m) * time.Minute) }
	f.insert(t,
		f.request(at(1), "POST", "/pay", 500, 40, "c1"), f.request(at(10), "POST", "/pay", 503, 40, "c1"),
		f.request(at(20), "POST", "/pay", 500, 40, "c1"), f.request(at(21), "GET", "/cart", 200, 10, "c1"),
		f.request(at(5), "GET", "/cart", 502, 90, "c2"), f.request(at(6), "GET", "/cart", 200, 10, "c2"),
		f.request(at(30), "POST", "/pay", 412, 25, "c3"), f.request(at(31), "POST", "/pay", 412, 25, "c3"),
		f.request(at(2), "GET", "/cart", 200, 10, "ok"), f.request(at(3), "GET", "/cart", 200, 10, "ok"),
		f.request(at(4), "POST", "/pay", 500, 30, ""), f.request(at(7), "POST", "/pay", 500, 30, ""),
		f.request(at(8), "GET", "/cart", 200, 10, ""),
		f.request(f.started.Add(-time.Minute), "POST", "/pay", 500, 30, "before"),
		f.request(f.now.Add(time.Minute), "POST", "/pay", 500, 30, "after"),
	)

	got, err := incidents.NewReader(f.conn).Compute(f.ctx, f.scope(f.now))
	if err != nil {
		t.Fatal(err)
	}

	want := []incidents.AffectedConsumer{
		{ID: "c1", Name: "name-c1", Requests: 4, Failures: 3, FirstAt: at(1), LastAt: at(20)},
		{ID: "c3", Name: "name-c3", Requests: 2, Failures: 2, FirstAt: at(30), LastAt: at(31)},
		{ID: "c2", Name: "name-c2", Requests: 2, Failures: 1, FirstAt: at(5), LastAt: at(5)},
	}
	if len(got.Consumers) != len(want) {
		t.Fatalf("consumers = %+v, want %d (the Consumer with only successes is not listed)", got.Consumers, len(want))
	}
	for i, w := range want {
		if g := got.Consumers[i]; g != w {
			t.Errorf("consumer %d = %+v, want %+v", i, g, w)
		}
	}
	// 6 failures of identified Consumers plus 2 anonymous.
	if a := got.Anonymous; a.Requests != 3 || a.Failures != 2 || math.Abs(a.Share-0.25) > 1e-9 {
		t.Errorf("anonymous = %+v, want 3 requests, 2 failures, share 0.25", a)
	}
	if len(got.Endpoints) != 2 || got.Endpoints[0].Path != "/pay" || got.Endpoints[0].Failures != 7 || got.Endpoints[0].Requests != 7 ||
		got.Endpoints[1].Path != "/cart" || got.Endpoints[1].Failures != 1 || got.Endpoints[1].Requests != 6 {
		t.Errorf("endpoints = %+v", got.Endpoints)
	}
	if got.PeakFailingShare != 1 {
		t.Errorf("peak failing share = %v, want 1 (minute 1 failed entirely)", got.PeakFailingShare)
	}
	if got.Failures != 8 {
		t.Errorf("failures = %d, want 8 (6 identified plus 2 anonymous)", got.Failures)
	}
	// The two hours fold into 24 steps of 5 minutes.
	wantTrend := make([]int64, 24)
	wantTrend[0], wantTrend[1], wantTrend[2], wantTrend[4], wantTrend[6] = 2, 2, 1, 1, 2
	if !slices.Equal(got.Trend, wantTrend) {
		t.Errorf("trend = %v, want %v", got.Trend, wantTrend)
	}
}

// TestImpactDegradedResponses: a latency-only Incident counts responses slower
// than the rule's threshold, so a Consumer with only slow 200s is affected.
func TestImpactDegradedResponses(t *testing.T) {
	f := newImpactFixture(t)
	f.insert(t,
		f.request(f.started.Add(time.Minute), "GET", "/cart", 200, 900, "slow"),
		f.request(f.started.Add(2*time.Minute), "GET", "/cart", 200, 100, "fast"),
		f.request(f.started.Add(3*time.Minute), "GET", "/cart", 500, 100, "broken"),
	)
	scope := f.scope(f.now)
	scope.Failure = incidents.FailureOf([]incidents.RuleCriteria{{Metric: "p95", Threshold: 800}})
	got, err := incidents.NewReader(f.conn).Compute(f.ctx, scope)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Consumers) != 1 || got.Consumers[0].ID != "slow" {
		t.Fatalf("consumers = %+v, want only the slow one", got.Consumers)
	}
}

// TestImpactSummaryRefresh: the cached summary refreshes every five minutes
// while the Incident is open and stops changing once it has resolved.
func TestImpactSummaryRefresh(t *testing.T) {
	f := newImpactFixture(t)
	inc := f.openIncident(t, "server_errors", 1)
	now := f.now
	refresher := incidents.NewRefresher(f.pool, incidents.NewReader(f.conn), testutil.Logger(t), incidents.RefreshOptions{Now: func() time.Time { return now }})
	run := func() {
		t.Helper()
		if err := refresher.Run(f.ctx); err != nil {
			t.Fatal(err)
		}
	}
	consumers := func() int32 {
		t.Helper()
		c := f.cached(t, inc.ID)
		if c.Consumers == nil {
			t.Fatal("no summary cached")
		}
		return *c.Consumers
	}
	failFor := func(m int, consumer string) {
		f.insert(t,
			f.request(f.started.Add(time.Duration(m)*time.Minute), "POST", "/pay", 500, 30, consumer),
			f.request(f.started.Add(time.Duration(m)*time.Minute), "POST", "/pay", 404, 30, "client-only"),
		)
	}

	failFor(1, "c1")
	run()
	if c := f.cached(t, inc.ID); consumers() != 1 || c.Final || *c.Endpoints != 1 {
		t.Fatalf("after the first run: %+v (a 404 is not a failure of a server-errors rule)", c)
	}
	if c := f.cached(t, inc.ID); c.Failures == nil || *c.Failures != 1 || len(c.Trend) != 24 || c.Trend[0] != 1 {
		t.Fatalf("after the first run the cached failures are %v with trend %v, want 1 failure in the first of 24 steps", c.Failures, c.Trend)
	}

	failFor(2, "c2")
	now = now.Add(4 * time.Minute)
	run()
	if got := consumers(); got != 1 {
		t.Fatalf("consumers = %d after 4 minutes, want the cached 1", got)
	}
	now = now.Add(time.Minute)
	run()
	if got := consumers(); got != 2 {
		t.Fatalf("consumers = %d after 5 minutes, want 2", got)
	}

	failFor(3, "c3")
	resolvedAt := now
	if _, err := db.New(f.pool).ResolveIncident(f.ctx, db.ResolveIncidentParams{ID: inc.ID, ResolvedAt: resolvedAt}); err != nil {
		t.Fatal(err)
	}
	run()
	if c := f.cached(t, inc.ID); consumers() != 3 || !c.Final {
		t.Fatalf("resolved: %+v, want 3 consumers and final", c)
	}

	failFor(4, "c4")
	now = now.Add(time.Hour)
	run()
	if got := consumers(); got != 3 {
		t.Fatalf("consumers = %d after resolve, want it frozen at 3", got)
	}
}

// TestImpactQueryRuntime measures the Impact query on a 60-hour window.
func TestImpactQueryRuntime(t *testing.T) {
	f := newImpactFixture(t)
	f.started = f.now.Add(-60 * time.Hour)
	const perMinute = 100
	var rows []pipeline.RequestRow
	for m := range 60 * 60 { // minutes: 3600 of them is 60 hours
		for i := range perMinute {
			status := uint16(200)
			if (m+i)%7 == 0 {
				status = 500
			}
			consumer := fmt.Sprintf("c%d", (m*perMinute+i)%200)
			if i == 0 {
				consumer = ""
			}
			rows = append(rows, f.request(f.started.Add(time.Duration(m)*time.Minute+time.Duration(i*500)*time.Millisecond), "GET", fmt.Sprintf("/e%d", i%8), status, float64(10+i), consumer))
		}
		if len(rows) >= 50000 {
			f.insert(t, rows...)
			rows = rows[:0]
		}
	}
	f.insert(t, rows...)

	start := time.Now()
	got, err := incidents.NewReader(f.conn).Compute(f.ctx, f.scope(f.now))
	took := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("IMPACT RUNTIME over 60h, %d rows: %s (%d consumers, %d endpoints)", 60*60*perMinute, took, len(got.Consumers), len(got.Endpoints))
	if took > 10*time.Second {
		t.Fatalf("Impact took %s", took)
	}
}
