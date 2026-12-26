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
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/testutil"
)

type releaseEnvOut struct {
	Name     string  `json:"name"`
	Stage    string  `json:"stage"`
	Adoption float64 `json:"adoption"`
	Health   string  `json:"health"`
}

type releaseListOut struct {
	Releases []struct {
		ID           string          `json:"id"`
		Version      string          `json:"version"`
		Semver       bool            `json:"semver"`
		Environments []releaseEnvOut `json:"environments"`
		AppID        *string         `json:"app_id"`
		Metrics      struct {
			Requests        uint64  `json:"requests"`
			ServerErrorRate float64 `json:"server_error_rate"`
			P95Ms           float64 `json:"p95_ms"`
			NewIssues       int     `json:"new_issues"`
			DeployCount     int     `json:"deploy_count"`
		} `json:"metrics"`
	} `json:"releases"`
	NextCursor string `json:"next_cursor"`
}

type releaseMetricsOut struct {
	Requests        uint64  `json:"requests"`
	ErrorFreeRate   float64 `json:"error_free_rate"`
	ClientErrorRate float64 `json:"client_error_rate"`
	ServerErrorRate float64 `json:"server_error_rate"`
	P95Ms           float64 `json:"p95_ms"`
	Exceptions      uint64  `json:"exceptions"`
	NewIssues       int     `json:"new_issues"`
	Consumers       uint64  `json:"consumers"`
}

type releaseDetailOut struct {
	Release struct {
		Version      string          `json:"version"`
		CommitCount  int             `json:"commit_count"`
		Environments []releaseEnvOut `json:"environments"`
	} `json:"release"`
	Ordering    string `json:"ordering"`
	Environment string `json:"environment"`
	Current     *struct {
		Metrics releaseMetricsOut `json:"metrics"`
	} `json:"current"`
	Previous *struct {
		Version string            `json:"version"`
		Metrics releaseMetricsOut `json:"metrics"`
	} `json:"previous"`
}

// TestReleasesReadAndStage seeds two releases of one app (v1.0.0 served two
// hours ago, v1.1.0 serving the last hour), runs the adoption job, and reads
// every release operation: list (order, filters, paging), detail with the
// previous release, series, endpoints, deploys and commits.
func TestReleasesReadAndStage(t *testing.T) {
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
	mine, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "other", ProjectSlug: "bank", AppSlug: "ledger", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	q := db.New(pool)
	now := time.Now().UTC()
	app := mine.AppID
	touch := func(version string, at time.Time) uuid.UUID {
		t.Helper()
		p := releases.ParseColumns(version)
		row, err := q.TouchRelease(ctx, db.TouchReleaseParams{
			ProjectID: mine.ProjectID, AppID: &app, Version: version, Environment: "production", SeenAt: at, Source: releases.SourceSDK,
			SemverMajor: p.Major, SemverMinor: p.Minor, SemverPatch: p.Patch, SemverPrerelease: p.Prerelease, SemverBuild: p.Build,
		})
		if err != nil {
			t.Fatal(err)
		}
		return row.ReleaseID
	}
	oldID := touch("v1.0.0", now.Add(-3*time.Hour))
	touch("v1.0.0", now.Add(-70*time.Minute))
	newID := touch("v1.1.0", now.Add(-65*time.Minute))
	touch("v1.1.0", now)

	req := func(release, path string, ts time.Time, code uint16, ms float64) pipeline.RequestRow {
		return pipeline.RequestRow{
			ProjectID: mine.ProjectID, AppID: app, Environment: "production", Timestamp: ts, Method: "GET",
			Path: path, RawPath: path, StatusCode: code, ResponseTimeMs: ms, Release: release, ConsumerID: "acme",
		}
	}
	var rows []pipeline.RequestRow
	for i := range 10 { // v1.0.0: /orders with one 500, /legacy
		code := uint16(200)
		if i == 0 {
			code = 500
		}
		rows = append(rows, req("v1.0.0", "/orders", now.Add(-2*time.Hour+time.Duration(i)*time.Minute), code, 20))
	}
	for i := range 5 {
		rows = append(rows, req("v1.0.0", "/legacy", now.Add(-100*time.Minute+time.Duration(i)*time.Minute), 200, 10))
	}
	for i, code := range []uint16{200, 500, 500, 404, 200, 200, 200, 200} { // v1.1.0: /orders, /new
		rows = append(rows, req("v1.1.0", "/orders", now.Add(-50*time.Minute+time.Duration(i)*time.Minute), code, 40))
	}
	for i := range 4 {
		rows = append(rows, req("v1.1.0", "/new", now.Add(-10*time.Minute+time.Duration(i)*time.Minute), 200, 30))
	}
	// Another project's release of the same name: never read.
	other := req("v1.1.0", "/secret", now.Add(-5*time.Minute), 500, 1)
	other.ProjectID, other.AppID = theirs.ProjectID, theirs.AppID
	rows = append(rows, other)
	ins := pipeline.ClickHouseInserters(conn)
	if err := ins.Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}
	// v1.1.0 raises a new exception on a request answered 200.
	if err := ins.Logs(ctx, []pipeline.LogRow{{
		ProjectID: mine.ProjectID, AppID: app, Environment: "production", Timestamp: now.Add(-40 * time.Minute), Level: "ERROR",
		Message: "KeyError: 'sku'", LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders", StatusCode: 200,
		TraceID: "0123456789abcdef0123456789abcdef", Release: "v1.1.0", Fingerprint: "00000000000000aa", FingerprintVersion: 1,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := ins.Deploys(ctx, []pipeline.DeployRow{
		{ProjectID: mine.ProjectID, AppID: app, Environment: "production", Release: "v1.1.0", Commit: "cccc3333", DeployedAt: now.Add(-65 * time.Minute)},
		{ProjectID: mine.ProjectID, AppID: app, Environment: "production", Release: "v1.0.0", DeployedAt: now.Add(-3 * time.Hour)},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := releases.NewStore(pool).Record(ctx, mine.ProjectID, releases.Input{AppID: app, Version: "v1.1.0", Commits: []releases.Commit{
		{SHA: "cccc3333", Message: "three", Files: []releases.File{{Path: "a.py", Change: "M"}}}, {SHA: "bbbb2222", Message: "two"}, {SHA: "aaaa1111", Message: "one"},
	}}); err != nil {
		t.Fatal(err)
	}

	// Adoption: v1.0.0 was adopted once and serves nothing now, v1.1.0
	// serves everything of the last 15 minutes.
	adoptedAt := now.Add(-3 * time.Hour)
	if err := q.SetReleaseStage(ctx, db.SetReleaseStageParams{ReleaseID: oldID, Environment: "production", Stage: releases.StageAdopted, Adoption: 1, AdoptedAt: &adoptedAt}); err != nil {
		t.Fatal(err)
	}
	if err := releases.NewAdoption(pool, conn, logger).Run(ctx); err != nil {
		t.Fatal(err)
	}
	// Issues learn their first release from the upkeep job: new_issues counts them.
	if err := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	stage := func(id uuid.UUID) string {
		var s string
		if err := pool.QueryRow(ctx, `SELECT stage FROM release_environments WHERE release_id = $1`, id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	if s := stage(newID); s != releases.StageAdopted {
		t.Errorf("v1.1.0 stage = %s, want adopted", s)
	}
	if s := stage(oldID); s != releases.StageReplaced {
		t.Errorf("v1.0.0 stage = %s, want replaced", s)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithReleases(pool), nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(key, path string, want int, out any) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != want {
			t.Fatalf("GET %s: status %d, want %d: %s", path, resp.StatusCode, want, body)
		}
		if out != nil {
			if err := json.Unmarshal(body, out); err != nil {
				t.Fatal(err)
			}
		}
	}

	var list releaseListOut
	get(mine.ReadKey, "/api/v1/releases?range=6h", http.StatusOK, &list)
	if len(list.Releases) != 2 || list.Releases[0].Version != "v1.1.0" || list.Releases[1].Version != "v1.0.0" {
		t.Fatalf("list = %+v", list)
	}
	if m := list.Releases[0].Metrics; m.Requests != 12 || m.ServerErrorRate != 2.0/12 || m.P95Ms <= 0 || m.NewIssues != 1 || m.DeployCount != 1 {
		t.Errorf("v1.1.0 list metrics = %+v", m)
	}
	if m := list.Releases[1].Metrics; m.Requests != 15 || m.P95Ms <= 0 || m.NewIssues != 0 || m.DeployCount != 1 {
		t.Errorf("v1.0.0 list metrics = %+v", m)
	}
	var staging releaseListOut
	get(mine.ReadKey, "/api/v1/releases?range=6h&environment=staging", http.StatusOK, &staging)
	if len(staging.Releases) != 0 {
		t.Errorf("staging lists %+v", staging)
	}
	if e := list.Releases[0].Environments; len(e) != 1 || e[0].Stage != "adopted" || e[0].Adoption != 1 || e[0].Health != "unknown" {
		t.Errorf("v1.1.0 environments = %+v", e)
	}
	var page releaseListOut
	get(mine.ReadKey, "/api/v1/releases?limit=1&sort=version", http.StatusOK, &page)
	if len(page.Releases) != 1 || page.Releases[0].Version != "v1.1.0" || page.NextCursor == "" {
		t.Fatalf("page 1 = %+v", page)
	}
	get(mine.ReadKey, "/api/v1/releases?limit=1&sort=version&cursor="+page.NextCursor, http.StatusOK, &page)
	if len(page.Releases) != 1 || page.Releases[0].Version != "v1.0.0" || page.NextCursor != "" {
		t.Fatalf("page 2 = %+v", page)
	}
	get(mine.ReadKey, "/api/v1/releases?stage=replaced", http.StatusOK, &page)
	if len(page.Releases) != 1 || page.Releases[0].Version != "v1.0.0" {
		t.Fatalf("stage=replaced = %+v", page)
	}
	get(mine.ReadKey, "/api/v1/releases?q=1.1", http.StatusOK, &page)
	if len(page.Releases) != 1 || page.Releases[0].Version != "v1.1.0" {
		t.Fatalf("q=1.1 = %+v", page)
	}
	get(theirs.ReadKey, "/api/v1/releases", http.StatusOK, &page)
	if len(page.Releases) != 0 {
		t.Fatalf("another project lists %+v", page)
	}

	var d releaseDetailOut
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"?range=24h", http.StatusOK, &d)
	if d.Environment != "production" || d.Ordering != "time" || d.Current == nil || d.Previous == nil || d.Release.CommitCount != 3 {
		t.Fatalf("detail = %+v", d)
	}
	c := d.Current.Metrics
	if c.Requests != 12 || c.ErrorFreeRate != 9.0/12 || c.ClientErrorRate != 1.0/12 || c.ServerErrorRate != 2.0/12 ||
		c.Exceptions != 1 || c.NewIssues != 1 || c.Consumers != 1 || c.P95Ms <= 0 {
		t.Errorf("current metrics = %+v", c)
	}
	if p := d.Previous; p.Version != "v1.0.0" || p.Metrics.Requests != 15 || p.Metrics.NewIssues != 0 {
		t.Errorf("previous = %+v", p)
	}
	get(theirs.ReadKey, "/api/v1/releases/"+newID.String(), http.StatusNotFound, nil)
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"?environment=staging", http.StatusNotFound, nil)

	var series struct {
		BucketSeconds int `json:"bucket_seconds"`
		Points        []struct {
			Requests uint64  `json:"requests"`
			Share    float64 `json:"share"`
		} `json:"points"`
	}
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"/series?range=1h", http.StatusOK, &series)
	var total uint64
	for _, p := range series.Points {
		total += p.Requests
		if p.Requests > 0 && p.Share != 1 {
			t.Errorf("share = %v, want 1", p.Share)
		}
	}
	if series.BucketSeconds != 60 || len(series.Points) != 60 || total != 12 {
		t.Errorf("series: bucket %d, points %d, requests %d", series.BucketSeconds, len(series.Points), total)
	}

	var eps struct {
		Previous  *struct{ Version string } `json:"previous"`
		Endpoints []struct {
			Path   string `json:"path"`
			Change string `json:"change"`
			Before struct {
				Requests uint64 `json:"requests"`
			} `json:"before"`
			After struct {
				Requests     uint64 `json:"requests"`
				ServerErrors uint64 `json:"server_errors"`
			} `json:"after"`
		} `json:"endpoints"`
	}
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"/endpoints?range=24h", http.StatusOK, &eps)
	got := map[string]string{}
	for _, e := range eps.Endpoints {
		got[e.Path] = e.Change
		if e.Path == "/orders" && (e.Before.Requests != 10 || e.After.Requests != 8 || e.After.ServerErrors != 2) {
			t.Errorf("/orders = %+v", e)
		}
	}
	if eps.Previous == nil || got["/orders"] != "compared" || got["/new"] != "new" || got["/legacy"] != "gone" || len(got) != 3 {
		t.Errorf("endpoints = %+v", eps)
	}

	var deploys struct {
		Deploys []struct {
			ID     string `json:"id"`
			Commit string `json:"commit"`
		} `json:"deploys"`
	}
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"/deploys", http.StatusOK, &deploys)
	if len(deploys.Deploys) != 1 || deploys.Deploys[0].Commit != "cccc3333" || deploys.Deploys[0].ID == "" {
		t.Errorf("deploys = %+v", deploys)
	}

	var commits struct {
		Total   int `json:"total"`
		Commits []struct {
			SHA   string `json:"sha"`
			Files []struct {
				Path string `json:"path"`
			} `json:"files"`
		} `json:"commits"`
		NextCursor string `json:"next_cursor"`
	}
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"/commits?limit=2", http.StatusOK, &commits)
	if commits.Total != 3 || len(commits.Commits) != 2 || commits.Commits[0].SHA != "cccc3333" || len(commits.Commits[0].Files) != 1 || commits.NextCursor == "" {
		t.Fatalf("commits page 1 = %+v", commits)
	}
	get(mine.ReadKey, "/api/v1/releases/"+newID.String()+"/commits?limit=2&cursor="+commits.NextCursor, http.StatusOK, &commits)
	if len(commits.Commits) != 1 || commits.Commits[0].SHA != "aaaa1111" || commits.NextCursor != "" {
		t.Fatalf("commits page 2 = %+v", commits)
	}

	// A project-wide release of the same name (a deploy without app) reads
	// every app's traffic and Issues of the name, but only its own deploys.
	if _, err := q.TouchRelease(ctx, db.TouchReleaseParams{
		ProjectID: mine.ProjectID, Version: "v1.1.0", Environment: "production", SeenAt: now, Source: releases.SourceDeploy,
	}); err != nil {
		t.Fatal(err)
	}
	get(mine.ReadKey, "/api/v1/releases?range=6h&q=1.1", http.StatusOK, &page)
	if len(page.Releases) != 2 {
		t.Fatalf("q=1.1 with the project-wide release = %+v", page)
	}
	for _, r := range page.Releases {
		m := r.Metrics
		wantDeploys := 1
		if r.AppID == nil {
			wantDeploys = 0
		}
		if m.Requests != 12 || m.P95Ms <= 0 || m.NewIssues != 1 || m.DeployCount != wantDeploys {
			t.Errorf("v1.1.0 (app %v) list metrics = %+v", r.AppID, m)
		}
	}
}
