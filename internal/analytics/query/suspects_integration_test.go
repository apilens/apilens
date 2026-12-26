//go:build integration

package query_test

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	v1 "github.com/authzed/authzed-go/proto/authzed/api/v1"
	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	schema "github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/github"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

type suspectOut struct {
	SHA            string  `json:"sha"`
	ShortSHA       string  `json:"short_sha"`
	Message        string  `json:"message"`
	AuthorName     string  `json:"author_name"`
	Path           string  `json:"path"`
	Line           int     `json:"line"`
	Function       string  `json:"function"`
	CommitPath     string  `json:"commit_path"`
	FilesChanged   int     `json:"files_changed"`
	ReleaseID      *string `json:"release_id"`
	ReleaseVersion string  `json:"release_version"`
	URL            *string `json:"url"`
	Source         string  `json:"source"`
}

// fakeGitHubAPI answers the calls the connection makes: installation tokens,
// the installation's repositories, the OAuth code exchange and the user's
// installations. Installation 7 is acme's; the user of code "good" can see it.
func fakeGitHubAPI(t *testing.T) *httptest.Server {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /app/installations/7/access_tokens", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"token": "ghs_inst", "expires_at": time.Now().Add(time.Hour)})
	})
	mux.HandleFunc("GET /installation/repositories", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"repositories": [{"name": "infra", "owner": {"login": "acme"}}, {"name": "shop", "owner": {"login": "acme"}}]}`)
	})
	mux.HandleFunc("POST /login/oauth/access_token", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["code"] != "good" {
			_, _ = io.WriteString(w, `{"error": "bad_verification_code"}`)
			return
		}
		_, _ = io.WriteString(w, `{"access_token": "ghu_user"}`)
	})
	mux.HandleFunc("GET /user/installations", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"installations": [{"id": 7}]}`)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

// TestSuspectsAndGitHubConnection: the upkeep finds the suspect commit of an
// Issue in its first release's commits; get-issue shows it with its commit
// link; the release lists it as a suspect; "not the cause" hides it; and an
// admin connects and disconnects GitHub through the install link and the
// callback (against a fake GitHub).
func TestSuspectsAndGitHubConnection(t *testing.T) {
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
	editor, admin := uuid.New(), uuid.New()
	for _, u := range []struct {
		id   uuid.UUID
		name string
	}{{editor, "Ed Editor"}, {admin, "Ada Admin"}} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, u.id, u.id.String()+"@example.com", u.name); err != nil {
			t.Fatal(err)
		}
	}
	client := authz.New(sdb, nil, authz.Options{}, logger, nil)
	if _, err := client.WriteRelationships(ctx, seed.OrgID.String(), []*v1.RelationshipUpdate{
		touch("project", seed.ProjectID.String(), "org", "organization", seed.OrgID.String()),
		orgRoleDefault(seed.ProjectID.String(), "default_editor", seed.OrgID.String(), "member"),
		touch("organization", seed.OrgID.String(), "member", "user", editor.String()),
		touch("organization", seed.OrgID.String(), "admin", "user", admin.String()),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE projects SET repository_url = 'https://github.com/acme/shop' WHERE id = $1`, seed.ProjectID); err != nil {
		t.Fatal(err)
	}

	// v1.4.0 shipped two commits; the newer changed the frame's file.
	q := db.New(pool)
	now := time.Now().UTC().Truncate(time.Minute)
	rec, err := releases.NewStore(pool).Record(ctx, seed.ProjectID, releases.Input{AppID: seed.AppID, Version: "v1.4.0", Commits: []releases.Commit{
		{SHA: "a41c9e2d0c", Message: "moved the lock before payment.capture() (#412)", AuthorName: "dana", AuthorEmail: "dana@example.com",
			Files: []releases.File{{Path: "inventory/reserve.py", Change: "M"}, {Path: "tests/test_reserve.py", Change: "M"}}},
		{SHA: "bbbb2222", Message: "docs", Files: []releases.File{{Path: "README.md", Change: "M"}}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	const trace = "Traceback (most recent call last):\n  File \"/app/checkout/views.py\", line 142, in confirm\n    hold = reserve_stock(order)\n" +
		"  File \"/app/inventory/reserve.py\", line 88, in reserve_stock\n    with stock_lock(order.id, timeout=2):\n" +
		"LockTimeoutError: could not get stock lock"
	msg := "LockTimeoutError: could not get stock lock for order 7"
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{{
		ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production", Timestamp: now.Add(-10 * time.Minute), Level: "ERROR",
		Message: msg, LoggerName: "apilens.exception", EndpointMethod: "POST", EndpointPath: "/checkout", StatusCode: 500, Payload: trace,
		Release: "v1.4.0", Fingerprint: fingerprint.OfLog(msg, trace, ""), FingerprintVersion: fingerprint.Version,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	var issueID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM issues WHERE project_id = $1`, seed.ProjectID).Scan(&issueID); err != nil {
		t.Fatal(err)
	}

	gh := fakeGitHubAPI(t)
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	app, err := github.New(config.GitHubAppConfig{
		AppID: 42, Slug: "apilens-test", ClientID: "cid", ClientSecret: "cs", APIURL: gh.URL, WebURL: gh.URL,
		PrivateKey: string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
	}, gh.Client())
	if err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	api := srv.API()
	api.UseMiddleware(func(hctx huma.Context, next func(huma.Context)) {
		if id := hctx.Header("X-Test-User"); id != "" {
			hctx = huma.WithContext(hctx, authn.WithPrincipal(hctx.Context(), authn.Principal{Kind: authn.KindUser, UserID: uuid.MustParse(id)}))
		}
		next(hctx)
	})
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	guard := authz.NewGuard(client, authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	api.UseMiddleware(query.AuthMiddleware(api, verifier, guard))
	query.Register(api, query.NewService(conn, q).WithIssues(pool).WithReleases(pool).WithAlerts(pool, nil, nil).WithGitHub(app, pool, "https://ui.example.com"), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	call := func(method, path, user string, want int, out any) {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, method, ts.URL+path, nil)
		if user != "" {
			r.Header.Set("X-Test-User", user)
		} else {
			r.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		}
		resp, err := noRedirect.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != want {
			t.Fatalf("%s %s: status %d, want %d: %s", method, path, resp.StatusCode, want, body)
		}
		if out != nil {
			if err := json.Unmarshal(body, out); err != nil {
				t.Fatal(err)
			}
		}
	}

	// The suspect on the Issue.
	var d struct {
		Suspect *suspectOut `json:"suspect"`
	}
	call(http.MethodGet, "/api/v1/issues/"+issueID, "", http.StatusOK, &d)
	s := d.Suspect
	if s == nil || s.SHA != "a41c9e2d0c" || s.ShortSHA != "a41c9e2" || s.AuthorName != "dana" || s.Path != "/app/inventory/reserve.py" || s.Line != 88 ||
		s.Function != "reserve_stock" || s.CommitPath != "inventory/reserve.py" || s.FilesChanged != 2 || s.Source != "release_commits" ||
		s.ReleaseVersion != "v1.4.0" || s.ReleaseID == nil || *s.ReleaseID != rec.ID.String() ||
		s.URL == nil || *s.URL != "https://github.com/acme/shop/commit/a41c9e2d0c" {
		t.Fatalf("suspect = %+v", s)
	}

	// The release says which of its commits are suspects.
	var rs struct {
		Commits []struct {
			SHA        string   `json:"sha"`
			IssueCount int      `json:"issue_count"`
			IssueIDs   []string `json:"issue_ids"`
		} `json:"commits"`
	}
	call(http.MethodGet, "/api/v1/releases/"+rec.ID.String()+"/suspects", "", http.StatusOK, &rs)
	if len(rs.Commits) != 1 || rs.Commits[0].SHA != "a41c9e2d0c" || rs.Commits[0].IssueCount != 1 || rs.Commits[0].IssueIDs[0] != issueID {
		t.Fatalf("release suspects = %+v", rs)
	}
	call(http.MethodGet, "/api/v1/releases/"+uuid.NewString()+"/suspects", "", http.StatusNotFound, nil)

	// An Incident the Issue caused shows the same suspect.
	if _, err := pool.Exec(ctx, `INSERT INTO incidents (id, project_id, ref, environment, app_ids, title, cause_key, started_at, last_alert_at, cause_fingerprint)
		SELECT gen_random_uuid(), project_id, 1, 'production', ARRAY[app_id], 'Checkout failing', 'k', now(), now(), fingerprint FROM issues WHERE id = $1`, issueID); err != nil {
		t.Fatal(err)
	}
	var inc struct {
		Suspect *suspectOut `json:"suspect"`
	}
	call(http.MethodGet, "/api/v1/projects/shop/incidents/1", editor.String(), http.StatusOK, &inc)
	if inc.Suspect == nil || inc.Suspect.SHA != "a41c9e2d0c" {
		t.Fatalf("incident suspect = %+v", inc.Suspect)
	}

	// Not the cause.
	dismiss := "/api/v1/projects/shop/issues/" + issueID + "/suspect/dismiss"
	var dm struct{ SHA string }
	call(http.MethodPost, dismiss, editor.String(), http.StatusOK, &dm)
	if dm.SHA != "a41c9e2d0c" {
		t.Fatalf("dismissed %q", dm.SHA)
	}
	call(http.MethodGet, "/api/v1/issues/"+issueID, "", http.StatusOK, &d)
	if d.Suspect != nil {
		t.Fatalf("a dismissed suspect is still shown: %+v", d.Suspect)
	}
	call(http.MethodPost, dismiss, editor.String(), http.StatusNotFound, nil)
	var dismissedBy string
	if err := pool.QueryRow(ctx, `SELECT dismissed_by::text FROM issue_suspect_dismissals WHERE sha = 'a41c9e2d0c'`).Scan(&dismissedBy); err != nil || dismissedBy != editor.String() {
		t.Fatalf("dismissal by %q, %v", dismissedBy, err)
	}
	call(http.MethodGet, "/api/v1/releases/"+rec.ID.String()+"/suspects", "", http.StatusOK, &rs)
	if len(rs.Commits) != 0 {
		t.Fatalf("release suspects after the dismissal = %+v", rs)
	}

	// The GitHub connection. The project's repository link names the
	// repository to read when it is on the App's GitHub (the fake here); the
	// installation's first repository is another one.
	if _, err := pool.Exec(ctx, `UPDATE projects SET repository_url = $2 WHERE id = $1`, seed.ProjectID, gh.URL+"/acme/shop"); err != nil {
		t.Fatal(err)
	}
	type connOut struct {
		Configured bool   `json:"configured"`
		AppSlug    string `json:"app_slug"`
		Connection *struct {
			Owner, Repo string
			ConnectedBy string `json:"connected_by"`
		} `json:"connection"`
	}
	connPath := "/api/v1/projects/shop/repository-connection"
	var c connOut
	call(http.MethodGet, connPath, editor.String(), http.StatusOK, &c)
	if !c.Configured || c.AppSlug != "apilens-test" || c.Connection != nil {
		t.Fatalf("before connecting: %+v", c)
	}
	call(http.MethodPost, connPath+"/start", editor.String(), http.StatusForbidden, nil)
	var st struct {
		InstallURL string `json:"install_url"`
	}
	call(http.MethodPost, connPath+"/start", admin.String(), http.StatusOK, &st)
	u, err := url.Parse(st.InstallURL)
	if err != nil || u.Path != "/apps/apilens-test/installations/new" || u.Query().Get("state") == "" {
		t.Fatalf("install url %q", st.InstallURL)
	}
	state := u.Query().Get("state")
	back := func(v url.Values) string {
		t.Helper()
		r, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+query.GitHubCallbackPath+"?"+v.Encode(), nil)
		resp, err := noRedirect.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusFound {
			t.Fatalf("callback %v: status %d", v, resp.StatusCode)
		}
		return resp.Header.Get("Location")
	}
	if loc := back(url.Values{"installation_id": {"7"}, "state": {state + "x"}, "code": {"good"}}); loc != "https://ui.example.com/" {
		t.Fatalf("forged state went to %q", loc)
	}
	if loc := back(url.Values{"installation_id": {"7"}, "state": {state}, "code": {"bad"}}); !strings.HasSuffix(loc, "?github=failed") {
		t.Fatalf("bad code went to %q", loc)
	}
	if loc := back(url.Values{"installation_id": {"9"}, "state": {state}, "code": {"good"}}); !strings.HasSuffix(loc, "?github=not_allowed") {
		t.Fatalf("someone else's installation went to %q", loc)
	}
	if loc := back(url.Values{"installation_id": {"7"}, "state": {state}, "code": {"good"}, "setup_action": {"install"}}); loc != "https://ui.example.com/project/shop/settings/integrations?github=connected" {
		t.Fatalf("connect went to %q", loc)
	}
	call(http.MethodGet, connPath, editor.String(), http.StatusOK, &c)
	if c.Connection == nil || c.Connection.Owner != "acme" || c.Connection.Repo != "shop" || c.Connection.ConnectedBy != "Ada Admin" {
		t.Fatalf("after connecting: %+v", c.Connection)
	}
	call(http.MethodDelete, connPath, editor.String(), http.StatusForbidden, nil)
	call(http.MethodDelete, connPath, admin.String(), http.StatusNoContent, nil)
	call(http.MethodDelete, connPath, admin.String(), http.StatusNotFound, nil)
	call(http.MethodGet, connPath, editor.String(), http.StatusOK, &c)
	if c.Connection != nil {
		t.Fatalf("after disconnecting: %+v", c.Connection)
	}
}
