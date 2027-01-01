//go:build integration

package query_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
	"github.com/apilens/apilens/internal/testutil/seed"
)

// TestAppTraffic runs GET /api/v1/traffic/apps: every active app of the project in one read, with
// its totals, the window before, a zero-filled sparkline and its reporting state; an app without
// requests or heartbeats is listed with zeros and "never"; another project's data stays out.
func TestAppTraffic(t *testing.T) {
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
	mine, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "other", ProjectSlug: "bank", AppSlug: "ledger", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	billing, err := q.InsertApp(ctx, db.InsertAppParams{ID: uuid.New(), ProjectID: mine.ProjectID, Slug: "billing", Name: "Billing", CreatedBy: "dashboard"})
	if err != nil {
		t.Fatal(err)
	}
	idle, err := q.InsertApp(ctx, db.InsertAppParams{ID: uuid.New(), ProjectID: mine.ProjectID, Slug: "idle", Name: "Idle", CreatedBy: "dashboard"})
	if err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithAlerts(pool, nil, nil), nil)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	now := time.Now().UTC()
	row := func(project, app uuid.UUID, ago time.Duration, code uint16, ms float64) pipeline.RequestRow {
		return pipeline.RequestRow{
			ProjectID: project, AppID: app, Environment: "production", Timestamp: now.Add(-ago),
			Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: code, ResponseTimeMs: ms,
		}
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, []pipeline.RequestRow{
		// storefront: 3 requests now (one 500), 1 in the hour before.
		row(mine.ProjectID, mine.AppID, 10*time.Minute, 200, 100),
		row(mine.ProjectID, mine.AppID, 20*time.Minute, 200, 100),
		row(mine.ProjectID, mine.AppID, 30*time.Minute, 500, 900),
		row(mine.ProjectID, mine.AppID, 90*time.Minute, 200, 100),
		// billing: 2 requests now, one 404.
		row(mine.ProjectID, billing.ID, 5*time.Minute, 200, 40),
		row(mine.ProjectID, billing.ID, 15*time.Minute, 404, 40),
		// another project's app.
		row(theirs.ProjectID, theirs.AppID, 5*time.Minute, 500, 10),
	}); err != nil {
		t.Fatal(err)
	}
	seed.Heartbeat(t, ctx, q, mine, seed.Instance{InstanceID: "web-1", SDKName: "apilenss", SDKVersion: "0.0.1", Release: "1.4.2", SeenAt: now.Add(-30 * time.Second)})
	seed.Heartbeat(t, ctx, q, mine, seed.Instance{Environment: "staging", InstanceID: "stg-1", SDKName: "apilenss", SDKVersion: "0.0.1", SeenAt: now.Add(-30 * time.Minute)})
	billingApp := mine
	billingApp.AppID = billing.ID
	seed.Heartbeat(t, ctx, q, billingApp, seed.Instance{InstanceID: "b-1", SDKName: "apilenss", SDKVersion: "0.0.1", SeenAt: now.Add(-3 * time.Hour)})

	ref := 0
	incident := func(app uuid.UUID, environment, state, severity string) {
		t.Helper()
		ref++
		resolvedAt := any(nil)
		if state == "resolved" {
			resolvedAt = now
		}
		if _, err := pool.Exec(ctx, `INSERT INTO incidents (id, project_id, ref, environment, app_ids, title, state, severity, cause_key, started_at, resolved_at, last_alert_at)
			VALUES ($1, $2, $3, $4, ARRAY[$5]::uuid[], 'Incident', $6, $7, $8, $9, $10, $9)`,
			uuid.New(), mine.ProjectID, ref, environment, app, state, severity, uuid.NewString(), now, resolvedAt); err != nil {
			t.Fatal(err)
		}
	}
	incident(mine.AppID, "production", "open", "low")
	incident(mine.AppID, "production", "acknowledged", "high")
	incident(mine.AppID, "staging", "open", "critical")
	incident(billing.ID, "production", "resolved", "critical")
	incident(idle.ID, "staging", "open", "medium")

	var out struct {
		Range         string             `json:"range"`
		BucketSeconds int                `json:"bucket_seconds"`
		Apps          []query.AppTraffic `json:"apps"`
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/traffic/apps?range=1h", nil)
	req.Header.Set("Authorization", "Bearer "+mine.ReadKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if out.Range != "1h" || out.BucketSeconds != 60 {
		t.Fatalf("range %q bucket %d", out.Range, out.BucketSeconds)
	}
	byID := map[string]query.AppTraffic{}
	for _, a := range out.Apps {
		byID[a.AppID] = a
	}
	if len(out.Apps) != 3 || byID[theirs.AppID.String()].AppID != "" {
		t.Fatalf("apps = %+v, want storefront, billing and idle only", out.Apps)
	}

	sf := byID[mine.AppID.String()]
	if sf.Requests != 3 || sf.ServerErrors != 1 || sf.ClientErrors != 0 || sf.P95Ms < 300 || sf.Apdex == nil {
		t.Fatalf("storefront = %+v", sf)
	}
	if sf.Previous == nil || sf.Previous.Requests != 1 {
		t.Fatalf("storefront previous = %+v, want 1 request", sf.Previous)
	}
	var sum uint64
	for _, p := range sf.Points {
		sum += p.Requests
	}
	if len(sf.Points) < 60 || sum != 3 {
		t.Fatalf("storefront points = %d, sum %d", len(sf.Points), sum)
	}
	if r := sf.Reporting; r == nil || r.Status != query.StatusReporting || len(r.Environments) != 2 ||
		r.Environments[0].Environment != "production" || r.Environments[0].Status != query.StatusReporting || r.Environments[1].Status != query.StatusStale ||
		len(r.SDKs) != 1 || r.SDKs[0].Name != "apilenss" || len(r.SDKs[0].Versions) != 1 {
		t.Fatalf("storefront reporting = %+v", sf.Reporting)
	}
	// Running now: only the instance seen in the last 2 minutes is live, with its release.
	if r := sf.Reporting; r.LiveInstances != 1 || len(r.Releases) != 1 || r.Releases[0] != (query.AppRunningRelease{Environment: "production", Release: "1.4.2", LiveInstances: 1}) {
		t.Fatalf("storefront running now = %d %+v", r.LiveInstances, r.Releases)
	}

	bl := byID[billing.ID.String()]
	if bl.Requests != 2 || bl.ClientErrors != 1 || bl.Previous != nil || bl.Reporting == nil || bl.Reporting.Status != query.StatusSilent ||
		bl.Reporting.LiveInstances != 0 || len(bl.Reporting.Releases) != 0 {
		t.Fatalf("billing = %+v", bl)
	}
	// The worst open Incident's Severity per app: resolved ones and other environments do not count.
	severity := func(env string) map[string]string {
		t.Helper()
		var got struct {
			Apps []struct {
				AppID    string  `json:"app_id"`
				Severity *string `json:"open_incident_severity"`
			} `json:"apps"`
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/traffic/apps?range=1h&env="+env, nil)
		req.Header.Set("Authorization", "Bearer "+mine.ReadKey)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		m := map[string]string{}
		for _, a := range got.Apps {
			m[a.AppID] = "none"
			if a.Severity != nil {
				m[a.AppID] = *a.Severity
			}
		}
		return m
	}
	for _, c := range []struct {
		env                       string
		storefront, billing, idle string
	}{
		{"", "critical", "none", "medium"},
		{"production", "high", "none", "none"},
		{"staging", "critical", "none", "medium"},
	} {
		got := severity(c.env)
		if got[mine.AppID.String()] != c.storefront || got[billing.ID.String()] != c.billing || got[idle.ID.String()] != c.idle {
			t.Fatalf("env %q severities = %v, want storefront %s billing %s idle %s", c.env, got, c.storefront, c.billing, c.idle)
		}
	}

	id := byID[idle.ID.String()]
	if id.Requests != 0 || id.Apdex != nil || len(id.Points) != len(sf.Points) || id.Reporting == nil || id.Reporting.Status != query.StatusNever {
		t.Fatalf("idle = %+v", id)
	}
}
