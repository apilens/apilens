//go:build integration

package query_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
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
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

type releaseIssuesOut struct {
	Counts struct {
		New       int `json:"new"`
		Regressed int `json:"regressed"`
		Resolved  int `json:"resolved"`
		All       int `json:"all"`
	} `json:"counts"`
	Issues []struct {
		ID           string  `json:"id"`
		Title        string  `json:"title"`
		Status       string  `json:"status"`
		FirstRelease *string `json:"first_release"`
		LastRelease  *string `json:"last_release"`
		Occurrences  uint64  `json:"occurrences"`
	} `json:"issues"`
	NextCursor string `json:"next_cursor"`
}

type issueReleaseOut struct {
	Status             string            `json:"status"`
	FirstRelease       *string           `json:"first_release"`
	LastRelease        *string           `json:"last_release"`
	Resolution         string            `json:"resolution"`
	ResolvedInRelease  *string           `json:"resolved_in_release"`
	ResolvedInCommit   *string           `json:"resolved_in_commit"`
	RegressedInRelease *string           `json:"regressed_in_release"`
	ReleaseIDs         map[string]string `json:"release_ids"`
	CurrentRelease     *string           `json:"current_release"`
	CurrentReleaseID   *string           `json:"current_release_id"`
	ReleaseOrdering    string            `json:"release_ordering"`
}

func releaseOrNil(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

// TestIssuesKnowReleases: the upkeep job gives Issues their first and last
// release; set-issue-status resolves now, in the next release, in a release
// and in a commit (and refuses what does not make sense with a plain 422);
// get-issue shows it all; a release lists its new, regressed, resolved and
// all Issues; and a release's new_issues counts Issues first seen in it.
func TestIssuesKnowReleases(t *testing.T) {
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
	other, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "globex", ProjectSlug: "billing", AppSlug: "invoices", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	editor := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name) VALUES ($1, $2, 'Ed Editor')`, editor, editor.String()+"@example.com"); err != nil {
		t.Fatal(err)
	}
	client := authz.New(sdb, nil, authz.Options{}, logger, nil)
	if _, err := client.WriteRelationships(ctx, seed.OrgID.String(), []*v1.RelationshipUpdate{
		touch("project", seed.ProjectID.String(), "org", "organization", seed.OrgID.String()),
		orgRoleDefault(seed.ProjectID.String(), "default_editor", seed.OrgID.String(), "member"),
		touch("organization", seed.OrgID.String(), "member", "user", editor.String()),
	}); err != nil {
		t.Fatal(err)
	}

	q := db.New(pool)
	now := time.Now().UTC().Truncate(time.Minute)
	app := seed.AppID
	release := func(version string, at time.Time) uuid.UUID {
		t.Helper()
		p := releases.ParseColumns(version)
		row, err := q.TouchRelease(ctx, db.TouchReleaseParams{
			ProjectID: seed.ProjectID, AppID: &app, Version: version, Environment: "production", SeenAt: at, Source: releases.SourceSDK,
			SemverMajor: p.Major, SemverMinor: p.Minor, SemverPatch: p.Patch, SemverPrerelease: p.Prerelease, SemverBuild: p.Build,
		})
		if err != nil {
			t.Fatal(err)
		}
		return row.ReleaseID
	}
	v10 := release("v1.0.0", now.Add(-3*time.Hour))
	v11 := release("v1.1.0", now.Add(-2*time.Hour))
	v12 := release("v1.2.0", now.Add(-time.Hour))
	if _, err := releases.NewStore(pool).Record(ctx, seed.ProjectID, releases.Input{AppID: app, Version: "v1.2.0",
		Commits: []releases.Commit{{SHA: "a41c9e2d0c"}, {SHA: "bbbb2222"}}}); err != nil {
		t.Fatal(err)
	}

	// Three Fingerprints: A in v1.0.0 and v1.1.0, B new in v1.1.0, C new in v1.2.0.
	exc := func(fp, release string, at time.Time) pipeline.LogRow {
		return pipeline.LogRow{
			ProjectID: seed.ProjectID, AppID: app, Environment: "production", Timestamp: at, Level: "ERROR",
			Message: "KeyError: " + fp, LoggerName: "apilens.exception", EndpointMethod: "GET", EndpointPath: "/orders", StatusCode: 500,
			Release: release, Fingerprint: fp, FingerprintVersion: 1,
		}
	}
	const fpA, fpB, fpC = "00000000000000aa", "00000000000000bb", "00000000000000cc"
	if err := pipeline.ClickHouseInserters(conn).Logs(ctx, []pipeline.LogRow{
		exc(fpA, "v1.0.0", now.Add(-170*time.Minute)), exc(fpA, "v1.1.0", now.Add(-100*time.Minute)), exc(fpA, "v1.1.0", now.Add(-99*time.Minute)),
		exc(fpB, "v1.1.0", now.Add(-90*time.Minute)),
		exc(fpC, "v1.2.0", now.Add(-30*time.Minute)),
	}); err != nil {
		t.Fatal(err)
	}
	if err := issues.New(pool, conn, logger, issues.Options{Settle: time.Minute}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	issueOf := func(fp string) string {
		var id string
		if err := pool.QueryRow(ctx, `SELECT id::text FROM issues WHERE fingerprint = $1`, fp).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	a, b, c := issueOf(fpA), issueOf(fpB), issueOf(fpC)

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
	query.Register(api, query.NewService(conn, q).WithIssues(pool).WithReleases(pool), guard)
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
	set := func(id string, body map[string]string, want int) (issueReleaseOut, string) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequestWithContext(ctx, http.MethodPut, ts.URL+"/api/v1/projects/shop/issues/"+id+"/status", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Test-User", editor.String())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		text, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != want {
			t.Fatalf("PUT %v: status %d, want %d: %s", body, resp.StatusCode, want, text)
		}
		var out issueReleaseOut
		if want == http.StatusOK {
			if err := json.Unmarshal(text, &out); err != nil {
				t.Fatal(err)
			}
		}
		return out, string(text)
	}
	releaseIssues := func(id uuid.UUID, query string) releaseIssuesOut {
		t.Helper()
		var out releaseIssuesOut
		get(seed.ReadKey, "/api/v1/releases/"+id.String()+"/issues"+query, http.StatusOK, &out)
		return out
	}

	// get-issue: first and last release, links, the current release.
	var d issueReleaseOut
	get(seed.ReadKey, "/api/v1/issues/"+a, http.StatusOK, &d)
	if releaseOrNil(d.FirstRelease) != "v1.0.0" || releaseOrNil(d.LastRelease) != "v1.1.0" || d.Resolution != "none" ||
		d.ReleaseIDs["v1.0.0"] != v10.String() || d.ReleaseIDs["v1.1.0"] != v11.String() ||
		releaseOrNil(d.CurrentRelease) != "v1.2.0" || releaseOrNil(d.CurrentReleaseID) != v12.String() || d.ReleaseOrdering != "time" {
		t.Fatalf("issue A = %+v (first %s, last %s, current %s)", d, releaseOrNil(d.FirstRelease), releaseOrNil(d.LastRelease), releaseOrNil(d.CurrentRelease))
	}

	// A release's Issues.
	r11 := releaseIssues(v11, "")
	if r11.Counts.New != 1 || r11.Counts.All != 2 || r11.Counts.Regressed != 0 || r11.Counts.Resolved != 0 || len(r11.Issues) != 2 ||
		r11.Issues[0].ID != a || r11.Issues[0].Occurrences != 2 || r11.Issues[1].ID != b || r11.Issues[1].Occurrences != 1 {
		t.Fatalf("v1.1.0 issues = %+v", r11)
	}
	if got := releaseIssues(v11, "?kind=new"); len(got.Issues) != 1 || got.Issues[0].ID != b || releaseOrNil(got.Issues[0].FirstRelease) != "v1.1.0" {
		t.Fatalf("v1.1.0 new = %+v", got)
	}
	if got := releaseIssues(v11, "?limit=1"); len(got.Issues) != 1 || got.NextCursor != "1" {
		t.Fatalf("v1.1.0 page 1 = %+v", got)
	}
	if got := releaseIssues(v11, "?limit=1&cursor=1"); len(got.Issues) != 1 || got.Issues[0].ID != b || got.NextCursor != "" {
		t.Fatalf("v1.1.0 page 2 = %+v", got)
	}
	if got := releaseIssues(v11, "?environment=production"); got.Counts.All != 2 {
		t.Fatalf("v1.1.0 in production = %+v", got)
	}
	get(seed.ReadKey, "/api/v1/releases/"+v11.String()+"/issues?environment=staging", http.StatusNotFound, nil)
	get(other.ReadKey, "/api/v1/releases/"+v11.String()+"/issues", http.StatusNotFound, nil)

	// The release detail's new_issues counts Issues first seen in it.
	var detail releaseDetailOut
	get(seed.ReadKey, "/api/v1/releases/"+v11.String(), http.StatusOK, &detail)
	if detail.Current == nil || detail.Current.Metrics.NewIssues != 1 {
		t.Fatalf("v1.1.0 detail = %+v", detail)
	}

	// set-issue-status refuses what makes no sense, in plain words.
	for _, bad := range []struct {
		body map[string]string
		says string
	}{
		{map[string]string{"status": "ignored", "resolution": "now"}, "only when status is resolved"},
		{map[string]string{"status": "resolved", "resolution": "in_release", "release": "v9.9.9"}, "v9.9.9 is not a release of this app"},
		{map[string]string{"status": "resolved", "resolution": "in_commit"}, "needs a commit"},
		{map[string]string{"status": "resolved", "resolution": "in_commit", "commit": "zzzz"}, "4 to 64 hex digits"},
		{map[string]string{"status": "resolved", "resolution": "now", "release": "v1.1.0"}, "release applies only"},
	} {
		if _, text := set(a, bad.body, http.StatusUnprocessableEntity); !bytes.Contains([]byte(text), []byte(bad.says)) {
			t.Errorf("PUT %v: %s, want it to say %q", bad.body, text, bad.says)
		}
	}

	// Resolve in the current release, in the next release, in a commit.
	got, _ := set(a, map[string]string{"status": "resolved", "resolution": "in_release"}, http.StatusOK)
	if got.Status != "resolved" || got.Resolution != "in_release" || releaseOrNil(got.ResolvedInRelease) != "v1.2.0" {
		t.Fatalf("in current release = %+v", got)
	}
	got, _ = set(a, map[string]string{"status": "resolved", "resolution": "in_release", "release": "v1.1.0"}, http.StatusOK)
	if got.Resolution != "in_release" || releaseOrNil(got.ResolvedInRelease) != "v1.1.0" {
		t.Fatalf("re-resolving in v1.1.0 = %+v", got)
	}
	got, _ = set(b, map[string]string{"status": "resolved", "resolution": "next_release"}, http.StatusOK)
	if got.Resolution != "next_release" || releaseOrNil(got.ResolvedInRelease) != "v1.2.0" {
		t.Fatalf("next release = %+v", got)
	}
	got, _ = set(c, map[string]string{"status": "resolved", "resolution": "in_commit", "commit": "A41C9E2"}, http.StatusOK)
	if got.Resolution != "in_commit" || releaseOrNil(got.ResolvedInCommit) != "a41c9e2" || releaseOrNil(got.ResolvedInRelease) != "v1.2.0" {
		t.Fatalf("in commit = %+v (in %s)", got, releaseOrNil(got.ResolvedInRelease))
	}

	// Resolved in v1.1.0 (A, in_release) and v1.2.0 (C, its commit
	// shipped there); B is resolved in the release after v1.2.0.
	if got := releaseIssues(v11, "?kind=resolved"); got.Counts.Resolved != 1 || len(got.Issues) != 1 || got.Issues[0].ID != a {
		t.Fatalf("v1.1.0 resolved = %+v", got)
	}
	if got := releaseIssues(v12, "?kind=resolved"); got.Counts.Resolved != 1 || got.Issues[0].ID != c || got.Counts.New != 1 {
		t.Fatalf("v1.2.0 resolved = %+v", got)
	}
	v13 := release("v1.3.0", now)
	if got := releaseIssues(v13, "?kind=resolved"); got.Counts.Resolved != 1 || got.Issues[0].ID != b || got.Issues[0].Occurrences != 0 || got.Counts.All != 0 {
		t.Fatalf("v1.3.0 resolved = %+v", got)
	}

	// Unresolving clears the resolution; a regression shows in its release.
	got, _ = set(a, map[string]string{"status": "unresolved"}, http.StatusOK)
	if got.Resolution != "none" || got.ResolvedInRelease != nil {
		t.Fatalf("unresolved = %+v", got)
	}
	if _, err := pool.Exec(ctx, `UPDATE issues SET regressed = true, regressed_in_release = 'v1.3.0' WHERE id = $1`, a); err != nil {
		t.Fatal(err)
	}
	if got := releaseIssues(v13, "?kind=regressed"); got.Counts.Regressed != 1 || got.Issues[0].ID != a {
		t.Fatalf("v1.3.0 regressed = %+v", got)
	}
	get(seed.ReadKey, "/api/v1/issues/"+a, http.StatusOK, &d)
	if releaseOrNil(d.RegressedInRelease) != "v1.3.0" || d.ReleaseIDs["v1.3.0"] != v13.String() {
		t.Fatalf("regressed issue = %+v", d)
	}
}
