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
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"

	schema "github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

type apiImpact struct {
	Consumers []struct {
		ID       string    `json:"id"`
		Name     string    `json:"name"`
		Requests int64     `json:"requests"`
		Failures int64     `json:"failures"`
		FirstAt  time.Time `json:"first_at"`
		LastAt   time.Time `json:"last_at"`
	} `json:"consumers"`
	Anonymous struct {
		Requests int64   `json:"requests"`
		Failures int64   `json:"failures"`
		Share    float64 `json:"share"`
	} `json:"anonymous"`
	Endpoints []struct {
		Method       string  `json:"method"`
		Path         string  `json:"path"`
		Failures     int64   `json:"failures"`
		FailingShare float64 `json:"failing_share"`
		P95Ms        float64 `json:"p95_ms"`
	} `json:"endpoints"`
	PeakFailingShare float64 `json:"peak_failing_share"`
}

type apiImpactSummary struct {
	Impact *struct {
		AffectedConsumers int     `json:"affected_consumers"`
		AnonymousShare    float64 `json:"anonymous_share"`
		EndpointCount     int     `json:"endpoint_count"`
		PeakFailingShare  float64 `json:"peak_failing_share"`
	} `json:"impact"`
}

// TestIncidentImpact reads an Incident's Impact through the API, and the cached
// summary on the Incident and in the list once the refresh job has run.
func TestIncidentImpact(t *testing.T) {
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
	sdb, err := spicedb.Connect(testutil.SpiceDB(t))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sdb.Close() }()
	if err := spicedb.ApplySchema(ctx, sdb, schema.Schema, logger); err != nil {
		t.Fatal(err)
	}
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}

	started := time.Now().UTC().Truncate(time.Minute).Add(-time.Hour)
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		alert := uuid.New()
		if _, err := tx.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, $2)`, alert, started); err != nil {
			return err
		}
		_, err := incidents.Open(ctx, db.New(tx), incidents.Alert{
			ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Checkout errors"},
			ProjectID: seed.ProjectID, AppID: seed.AppID, AppName: "storefront", Environment: "production", StartedAt: started,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	req := func(min int, path string, status uint16, consumer string) pipeline.RequestRow {
		return pipeline.RequestRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: started.Add(time.Duration(min) * time.Minute),
			Method: "POST", Path: path, RawPath: path, StatusCode: status, ResponseTimeMs: 30, ConsumerID: consumer, ConsumerName: "name-" + consumer, Sampled: true,
		}
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, []pipeline.RequestRow{
		req(1, "/pay", 500, "acme"), req(2, "/pay", 500, "acme"), req(3, "/pay", 200, "acme"),
		req(4, "/cart", 502, "globex"), req(5, "/cart", 200, "initech"), req(6, "/pay", 500, ""),
	}); err != nil {
		t.Fatal(err)
	}

	guard := authz.NewGuard(authz.New(sdb, nil, authz.Options{}, logger, nil), authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, guard))
	query.Register(srv.API(), query.NewService(conn, q).WithAlerts(pool, nil, nil), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(path string, out any) int {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if out != nil && resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode
	}
	base := "/api/v1/projects/shop/incidents"

	var impact apiImpact
	if code := get(base+"/1/impact", &impact); code != http.StatusOK {
		t.Fatalf("impact status = %d", code)
	}
	if len(impact.Consumers) != 2 || impact.Consumers[0].ID != "acme" || impact.Consumers[0].Failures != 2 || impact.Consumers[0].Requests != 3 ||
		impact.Consumers[1].ID != "globex" || !impact.Consumers[0].FirstAt.Equal(started.Add(time.Minute)) || !impact.Consumers[0].LastAt.Equal(started.Add(2*time.Minute)) {
		t.Errorf("consumers = %+v", impact.Consumers)
	}
	if impact.Anonymous.Requests != 1 || impact.Anonymous.Failures != 1 || impact.Anonymous.Share != 0.25 {
		t.Errorf("anonymous = %+v, want 1 of 4 failures", impact.Anonymous)
	}
	if len(impact.Endpoints) != 2 || impact.Endpoints[0].Path != "/pay" || impact.Endpoints[0].Failures != 3 || impact.Endpoints[0].FailingShare != 0.75 || impact.Endpoints[0].P95Ms != 30 {
		t.Errorf("endpoints = %+v", impact.Endpoints)
	}
	if impact.PeakFailingShare != 1 {
		t.Errorf("peak = %v", impact.PeakFailingShare)
	}
	if code := get(base+"/99/impact", nil); code != http.StatusNotFound {
		t.Errorf("impact of an unknown Incident: status %d, want 404", code)
	}

	var detail apiImpactSummary
	get(base+"/1", &detail)
	if detail.Impact != nil {
		t.Errorf("summary before the first refresh = %+v, want null", detail.Impact)
	}
	if err := incidents.NewRefresher(pool, incidents.NewReader(conn), logger, incidents.RefreshOptions{}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	var list struct {
		Incidents []apiImpactSummary `json:"incidents"`
	}
	get(base, &list)
	get(base+"/1", &detail)
	for name, s := range map[string]*apiImpactSummary{"detail": &detail, "list": &list.Incidents[0]} {
		if s.Impact == nil || s.Impact.AffectedConsumers != 2 || s.Impact.EndpointCount != 2 || s.Impact.AnonymousShare != 0.25 || s.Impact.PeakFailingShare != 1 {
			t.Errorf("%s summary = %+v", name, s.Impact)
		}
	}
}
