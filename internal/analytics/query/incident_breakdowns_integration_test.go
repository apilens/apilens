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
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIncidentBreakdowns reads an Incident's cached Breakdowns through the API:
// empty before the first refresh, ranked after it, and a response message
// carries the server-caused state a person set since.
func TestIncidentBreakdowns(t *testing.T) {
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
	body := `{"message":"Insufficient disk space"}`
	fp := fingerprint.Response(412, body)
	var rows []pipeline.RequestRow
	for i := range 20 {
		r := pipeline.RequestRow{
			ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: started.Add(time.Duration(i+1) * time.Minute),
			Method: "POST", Path: "/upload", RawPath: "/upload", StatusCode: 200, ResponseTimeMs: 30, Release: "v1", Sampled: true,
		}
		if i < 10 {
			r.StatusCode, r.ResponsePayload, r.Fingerprint, r.FingerprintVersion, r.Release = 412, body, fp, uint8(fingerprint.Version), "v2"
		}
		rows = append(rows, r)
	}
	if err := pipeline.ClickHouseInserters(conn).Requests(ctx, rows); err != nil {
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
	path := "/api/v1/projects/shop/incidents/1/breakdowns"
	var got incidents.BreakdownsView
	if code := get(path, &got); code != http.StatusOK || got.Computed || len(got.Dimensions) != 0 {
		t.Fatalf("before the first refresh: status %d, %+v; want 200 and nothing computed", code, got)
	}
	if code := get("/api/v1/projects/shop/incidents/99/breakdowns", nil); code != http.StatusNotFound {
		t.Fatalf("unknown Incident: status %d, want 404", code)
	}

	if err := incidents.NewRefresher(pool, incidents.NewReader(conn), logger, incidents.RefreshOptions{}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	message := func() incidents.BreakdownValue {
		t.Helper()
		got = incidents.BreakdownsView{}
		if code := get(path, &got); code != http.StatusOK || !got.Computed {
			t.Fatalf("after the refresh: status %d, %+v", code, got)
		}
		for _, d := range got.Dimensions {
			if d.Dimension == incidents.DimMessage && len(d.Values) == 1 {
				return d.Values[0]
			}
		}
		t.Fatalf("no response message value in %+v", got)
		return incidents.BreakdownValue{}
	}
	m := message()
	if m.Label != "Insufficient disk space" || m.Fingerprint != fp || m.AppID != seed.AppID || m.ServerCaused != "" {
		t.Fatalf("message = %+v, want the 412 message with no server-caused state yet", m)
	}

	user := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES ($1, 'rev@example.com')`, user); err != nil {
		t.Fatal(err)
	}
	if _, err := issues.MarkServerCaused(ctx, pool, conn, seed.ProjectID, m.AppID, m.Fingerprint, issues.Confirmed, user, time.Now()); err != nil {
		t.Fatal(err)
	}
	if m := message(); m.ServerCaused != issues.Confirmed {
		t.Fatalf("server-caused = %q after confirming, want confirmed", m.ServerCaused)
	}
}
