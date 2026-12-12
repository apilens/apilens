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

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIssueFramesLinkToTheSource reads Issues of apps with different
// repositories: an in-app frame links to its file and line at the commit of
// the occurrence, for GitHub (inherited from the project, through a path
// mapping), GitLab and Bitbucket (the app's own). No link without a commit or a
// repository, and none for a frame of a library.
func TestIssueFramesLinkToTheSource(t *testing.T) {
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
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	addApp := func(slug string) uuid.UUID {
		id := uuid.New()
		exec(`INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, $3, $3)`, id, seed.ProjectID, slug)
		return id
	}
	ledger, mailer, bare := addApp("ledger"), addApp("mailer"), addApp("bare")
	exec(`UPDATE projects SET repository_url = 'https://github.com/acme/shop' WHERE id = $1`, seed.ProjectID)
	exec(`UPDATE apps SET path_from = '/app/', path_to = 'services/storefront/' WHERE id = $1`, seed.AppID)
	exec(`UPDATE apps SET repository_url = 'https://gitlab.com/acme/ledger' WHERE id = $1`, ledger)
	exec(`UPDATE apps SET repository_url = 'https://bitbucket.org/acme/mailer' WHERE id = $1`, mailer)

	now := time.Now().UTC().Truncate(time.Minute)
	exc := func(app uuid.UUID, commit, file string) pipeline.LogRow {
		p := "Traceback (most recent call last):\n  File \"" + file + "\", line 42, in load\n    raise KeyError(1)\nKeyError: 1"
		return pipeline.LogRow{
			ProjectID: seed.ProjectID, AppID: app, Environment: "production", Timestamp: now.Add(-10 * time.Minute), Level: "ERROR",
			Message: "KeyError: 1", LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders/{id}", StatusCode: 500,
			Payload: p, Fingerprint: fingerprint.OfLog("KeyError: 1", p, ""), FingerprintVersion: fingerprint.Version,
			Frames: stacktrace.Parse(p).JSON(), Commit: commit,
		}
	}
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{
		exc(seed.AppID, "c0ffee", "/app/orders.py"),
		exc(ledger, "c0ffee", "/srv/ledger/entries.py"),
		exc(mailer, "c0ffee", "/srv/mailer/send.py"),
		exc(bare, "", "/srv/bare/none.py"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute}).Run(ctx); err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	srv.API().UseMiddleware(query.AuthMiddleware(srv.API(), verifier, nil))
	query.Register(srv.API(), query.NewService(conn, q).WithIssues(pool), nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	get := func(path string, out any) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+path, nil)
		r.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: status %d", path, resp.StatusCode)
		}
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}

	var list issueList
	get("/api/v1/issues?range=24h", &list)
	if len(list.Issues) != 4 {
		t.Fatalf("issues = %+v", list.Issues)
	}
	type linked struct {
		Stack struct {
			Exceptions []struct {
				Frames []struct {
					File string `json:"file"`
					URL  string `json:"url"`
				} `json:"frames"`
			} `json:"exceptions"`
		} `json:"stack"`
		Samples []struct {
			Stack struct {
				Exceptions []struct {
					Frames []struct {
						URL string `json:"url"`
					} `json:"frames"`
				} `json:"exceptions"`
			} `json:"stack"`
		} `json:"samples"`
	}
	want := map[string]string{
		"storefront": "https://github.com/acme/shop/blob/c0ffee/services/storefront/orders.py#L42",
		"ledger":     "https://gitlab.com/acme/ledger/-/blob/c0ffee/srv/ledger/entries.py#L42",
		"mailer":     "https://bitbucket.org/acme/mailer/src/c0ffee/srv/mailer/send.py#send.py-42",
		"bare":       "",
	}
	for _, is := range list.Issues {
		var d linked
		get("/api/v1/issues/"+is.ID+"?range=24h", &d)
		if got := d.Stack.Exceptions[0].Frames[0].URL; got != want[is.App] {
			t.Errorf("%s: issue frame url = %q, want %q", is.App, got, want[is.App])
		}
		if got := d.Samples[0].Stack.Exceptions[0].Frames[0].URL; got != want[is.App] {
			t.Errorf("%s: sample frame url = %q, want %q", is.App, got, want[is.App])
		}
	}
}
