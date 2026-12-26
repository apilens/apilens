//go:build integration

package alerts_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// TestRuleOpensAndResolvesIncident steps one rule through a breach and its
// recovery, one evaluation per simulated minute, against real Postgres and
// ClickHouse. The rule counts requests (traffic over 0 in the last minute)
// and waits 2 minutes before notifying and 2 before resolving:
//
//	minute 1-4  requests arrive: pending at 1, triggered at 3
//	minute 5-7  none arrive:     resolving at 5, resolved at 7
//	minute 8-15 none arrive:     the Incident resolves at 15, 10 minutes after the clear at 5
func TestRuleOpensAndResolvesIncident(t *testing.T) {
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
	every := int32(60)
	row, err := q.CreateAlertRule(ctx, db.CreateAlertRuleParams{
		ID: uuid.New(), ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
		Name: "Checkout traffic", Metric: string(alerts.MetricTraffic), Condition: string(alerts.ConditionGT),
		Threshold: 0, WindowS: 60, EveryS: &every, NotifyAfterS: 120, ResolveAfterS: 120,
		Filters: []byte("{}"), ChannelIds: []uuid.UUID{}, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rule := alerts.Rule{
		ID: row.ID, ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
		Metric: alerts.MetricTraffic, Condition: alerts.ConditionGT, Threshold: 0, WindowS: 60,
		NotifyAfterS: 120, ResolveAfterS: 120,
	}

	t0 := time.Now().UTC().Truncate(time.Hour).Add(-time.Hour)
	minute := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	var requests []pipeline.RequestRow
	for m := 0; m < 4; m++ { // the window of evaluation m+1 is minute m
		requests = append(requests, pipeline.RequestRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: minute(m).Add(10 * time.Second),
			Method: "GET", Path: "/a", RawPath: "/a", StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
		})
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, requests); err != nil {
		t.Fatal(err)
	}
	ev := alerts.NewEvaluator(conn, pool, logger, prometheus.NewRegistry())
	list := func() []db.Incident {
		t.Helper()
		rows, err := q.ListIncidents(ctx, db.ListIncidentsParams{ProjectID: seed.ProjectID, States: []string{}, RowLimit: 10})
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}

	for m := 1; m <= 15; m++ {
		if _, _, err := ev.EvaluateAndRecord(ctx, rule, minute(m)); err != nil {
			t.Fatalf("minute %d: %v", m, err)
		}
		if _, err := ev.ResolveQuietIncidents(ctx, minute(m)); err != nil {
			t.Fatalf("minute %d sweep: %v", m, err)
		}
		incs := list()
		switch {
		case m < 3: // pending: the notify delay has not passed
			if len(incs) != 0 {
				t.Fatalf("minute %d: %d incidents before the notify delay passed", m, len(incs))
			}
		case m < 15:
			if len(incs) != 1 || incs[0].State != incidents.StateOpen {
				t.Fatalf("minute %d: incidents = %+v, want one open", m, incs)
			}
		default:
			if len(incs) != 1 || incs[0].State != incidents.StateResolved {
				t.Fatalf("minute %d: incidents = %+v, want one resolved", m, incs)
			}
		}
	}

	inc := list()[0]
	if got := incidents.Reference(inc.Ref); got != "INC-1" {
		t.Errorf("reference = %s", got)
	}
	if inc.Title != "Checkout traffic on Storefront · production" {
		t.Errorf("title = %q", inc.Title)
	}
	if inc.Severity != "medium" || inc.Environment != "production" || len(inc.AppIds) != 1 || inc.AppIds[0] != seed.AppID {
		t.Errorf("incident = %+v", inc)
	}
	// The breach began at minute 1; the Incident resolved at minute 15, 10
	// minutes after the clear at 5.
	if !inc.StartedAt.Equal(minute(1)) || inc.ResolvedAt == nil || !inc.ResolvedAt.Equal(minute(15)) {
		t.Errorf("started %v resolved %v, want %v and %v", inc.StartedAt, inc.ResolvedAt, minute(1), minute(15))
	}

	tl, err := q.ListIncidentTimeline(ctx, inc.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct{ kind, actor string }{
		{"opened", "rule"}, {"alert_joined", "rule"}, {"alert_resolved", "rule"}, {"resolved", "system"},
	}
	if len(tl) != len(want) {
		t.Fatalf("timeline = %+v, want %d entries", tl, len(want))
	}
	for i, w := range want {
		if tl[i].Kind != w.kind || tl[i].ActorKind != w.actor {
			t.Errorf("timeline[%d] = %s by %s, want %s by %s", i, tl[i].Kind, tl[i].ActorKind, w.kind, w.actor)
		}
	}
	if tl[0].ActorLabel != "Checkout traffic" {
		t.Errorf("opened actor label = %q", tl[0].ActorLabel)
	}

	var alertsOfIncident int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM alert_events WHERE incident_id = $1 AND rule_id = $2 AND state = 'resolved'`, inc.ID, rule.ID).Scan(&alertsOfIncident); err != nil {
		t.Fatal(err)
	}
	if alertsOfIncident != 1 {
		t.Errorf("alerts joined to the incident = %d, want 1", alertsOfIncident)
	}
}
