//go:build integration

package ingest_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIngestFindsReleasesAndServesCI runs the release paths against real
// Postgres: a release appears once a record names it (source sdk), a deploy
// sets its first deploy, POST /v1/releases adds commits and a URL, and
// GET /v1/releases/latest answers the newest head commit (404 before any).
func TestIngestFindsReleasesAndServesCI(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	ttl := time.Minute
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 10, TTL: ttl, NegativeTTL: ttl}, logger, nil)
	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	cfg := config.IngestConfig{MaxBodyBytes: 4 << 20, MaxRecordsPerRequest: 1000}
	ingest.New(verifier, catalog.NewAppResolver(q, ttl), discardSink{}, cfg, logger, nil).
		WithReleases(releases.NewRegistry(q, logger, prometheus.NewRegistry()), releases.NewStore(pool)).
		Register(srv.Mux())
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	call := func(method, path, body string, want int) map[string]any {
		t.Helper()
		var rd io.Reader
		if body != "" {
			rd = strings.NewReader(body)
		}
		req, _ := http.NewRequestWithContext(ctx, method, ts.URL+path, rd)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-Key", seed.APIKey)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, resp.StatusCode, want, raw)
		}
		out := map[string]any{}
		_ = json.Unmarshal(raw, &out)
		return out
	}
	type relRow struct {
		source, commit, url string
		commits             int
		firstDeploy         *time.Time
	}
	read := func(version string) (relRow, bool) {
		var r relRow
		err := pool.QueryRow(ctx, `SELECT r.source, r.commit, r.url, r.commit_count, e.first_deploy_at
			FROM releases r JOIN release_environments e ON e.release_id = r.id AND e.environment = 'production'
			WHERE r.project_id = $1 AND r.version = $2`, seed.ProjectID, version).Scan(&r.source, &r.commit, &r.url, &r.commits, &r.firstDeploy)
		return r, err == nil
	}
	waitFor := func(version string, ok func(relRow) bool) relRow {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if r, found := read(version); found && ok(r) {
				return r
			}
			time.Sleep(50 * time.Millisecond)
		}
		r, _ := read(version)
		t.Fatalf("release %s not as expected: %+v", version, r)
		return r
	}

	call(http.MethodGet, "/v1/releases/latest?app_id=storefront", "", http.StatusNotFound)

	now := time.Now().UTC().Format(time.RFC3339)
	call(http.MethodPost, "/v1/requests", `{"requests":[{"app_id":"storefront","timestamp":"`+now+
		`","method":"GET","path":"/orders","status_code":200,"release":"v1.0.0","commit":"aaaa1111"}]}`, http.StatusOK)
	r := waitFor("v1.0.0", func(r relRow) bool { return true })
	if r.source != releases.SourceSDK || r.commit != "aaaa1111" || r.firstDeploy != nil {
		t.Fatalf("v1.0.0 from data = %+v", r)
	}

	// A deploy of a new release creates it with its first deploy.
	// It is deployed now (no deployed_at), after v1.0.0 was first seen.
	time.Sleep(10 * time.Millisecond)
	call(http.MethodPost, "/v1/deploys", `{"deploys":[{"app_id":"storefront","release":"v1.1.0","commit":"bbbb2222"}]}`, http.StatusOK)
	r = waitFor("v1.1.0", func(r relRow) bool { return r.firstDeploy != nil })
	if r.source != releases.SourceDeploy || time.Since(*r.firstDeploy) > time.Minute {
		t.Fatalf("v1.1.0 from a deploy = %+v", r)
	}

	// CI adds commits and a URL; the head defaults to the first commit.
	out := call(http.MethodPost, "/v1/releases", `{"app_id":"storefront","version":"v1.1.0","environment":"production",
		"previous_commit":"aaaa1111","url":"https://ci.example/9",
		"commits":[{"sha":"cccc3333","message":"fix","author_name":"Ada","author_email":"ada@example.com","files":[{"path":"app.py","change":"M"}]},
		           {"sha":"bbbb2222","message":"feat"}]}`, http.StatusOK)
	if out["created"] != false || out["commit_count"] != float64(2) || out["commit"] != "cccc3333" {
		t.Fatalf("POST /v1/releases = %v", out)
	}
	r, _ = read("v1.1.0")
	if r.url != "https://ci.example/9" || r.commits != 2 || r.commit != "cccc3333" || r.source != releases.SourceDeploy {
		t.Fatalf("v1.1.0 after CI = %+v", r)
	}
	var files string
	if err := pool.QueryRow(ctx, `SELECT files::text FROM release_commits c JOIN releases r ON r.id = c.release_id
		WHERE r.version = 'v1.1.0' AND c.position = 0`).Scan(&files); err != nil || !strings.Contains(files, `"app.py"`) {
		t.Fatalf("head commit files = %q, %v", files, err)
	}

	latest := call(http.MethodGet, "/v1/releases/latest?app_id=storefront&environment=production", "", http.StatusOK)
	if latest["version"] != "v1.1.0" || latest["commit"] != "cccc3333" {
		t.Fatalf("latest = %v", latest)
	}

	// Limits and validation.
	call(http.MethodPost, "/v1/releases", `{"app_id":"storefront","version":""}`, http.StatusUnprocessableEntity)
	call(http.MethodPost, "/v1/releases", `{"app_id":"storefront","version":"x","commits":[{"sha":"ab"}]}`, http.StatusUnprocessableEntity)
}
