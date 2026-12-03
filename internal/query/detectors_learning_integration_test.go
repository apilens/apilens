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

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/testutil"
)

// TestDetectorsListLearningApps: the Detectors list names an app environment
// in its Learning period with when it ends, and stops naming it after 24 hours.
func TestDetectorsListLearningApps(t *testing.T) {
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
	now := time.Now().UTC().Truncate(time.Hour)
	first := now.Add(-5 * time.Hour)
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, []pipeline.RequestRow{{
		ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: first.Add(time.Minute),
		Method: "GET", Path: "/orders", RawPath: "/orders", StatusCode: 200, ResponseTimeMs: 10, Sampled: true,
	}}); err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithAlerts(pool, nil, nil), nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	list := func() []query.LearningApp {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/api/v1/projects/shop/detectors", nil)
		r.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d", resp.StatusCode)
		}
		var body struct {
			Learning []query.LearningApp `json:"learning"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		return body.Learning
	}

	got := list()
	if len(got) != 1 || got[0].App != "Storefront" || got[0].Environment != "production" || !got[0].Until.Equal(first.Add(24*time.Hour)) {
		t.Fatalf("learning = %+v, want Storefront/production until %v", got, first.Add(24*time.Hour))
	}
}
