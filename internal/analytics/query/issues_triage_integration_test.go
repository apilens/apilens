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
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

// TestIssueTriagePermissions: editors and admins resolve, ignore and unresolve
// Issues and the Issue records who and when; viewers and the read key are
// refused; another project's Issue is a 404.
func TestIssueTriagePermissions(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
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
	admin, editor, viewer := uuid.New(), uuid.New(), uuid.New()
	for u, name := range map[uuid.UUID]string{admin: "Ada Admin", editor: "Ed Editor", viewer: "Vic Viewer"} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, u, u.String()+"@example.com", name); err != nil {
			t.Fatal(err)
		}
	}
	client := authz.New(sdb, nil, authz.Options{}, logger, nil)
	if _, err := client.WriteRelationships(ctx, seed.OrgID.String(), []*v1.RelationshipUpdate{
		touch("project", seed.ProjectID.String(), "org", "organization", seed.OrgID.String()),
		orgRoleDefault(seed.ProjectID.String(), "default_editor", seed.OrgID.String(), "member"),
		orgRoleDefault(seed.ProjectID.String(), "default_viewer", seed.OrgID.String(), "viewer"),
		touch("organization", seed.OrgID.String(), "admin", "user", admin.String()),
		touch("organization", seed.OrgID.String(), "member", "user", editor.String()),
		touch("organization", seed.OrgID.String(), "viewer", "user", viewer.String()),
	}); err != nil {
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
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	guard := authz.NewGuard(client, authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	api.UseMiddleware(query.AuthMiddleware(api, verifier, guard))
	query.Register(api, query.NewService(nil, q).WithIssues(pool), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	newIssue := func(project, app uuid.UUID, fp string) string {
		var id string
		err := pool.QueryRow(ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, title, first_seen, last_seen)
			VALUES ($1, $2, $3, 1, 'exception', 'KeyError: x', now(), now()) RETURNING id::text`, project, app, fp).Scan(&id)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	issue := newIssue(seed.ProjectID, seed.AppID, "0123456789abcdef")
	foreign := newIssue(other.ProjectID, other.AppID, "fedcba9876543210")

	type summary struct {
		Status     string     `json:"status"`
		ResolvedAt *time.Time `json:"resolved_at"`
		ResolvedBy string     `json:"resolved_by"`
		IgnoredAt  *time.Time `json:"ignored_at"`
		IgnoredBy  string     `json:"ignored_by"`
		Regressed  bool       `json:"regressed"`
	}
	set := func(project, id string, user uuid.UUID, status string) (int, summary) {
		t.Helper()
		b, _ := json.Marshal(map[string]string{"status": status})
		req, _ := http.NewRequestWithContext(ctx, http.MethodPut, ts.URL+"/api/v1/projects/"+project+"/issues/"+id+"/status", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		if user != uuid.Nil {
			req.Header.Set("X-Test-User", user.String())
		} else {
			req.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var out summary
		if resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode, out
	}
	expect := func(want, got int, what string) {
		t.Helper()
		if got != want {
			t.Fatalf("%s: status %d, want %d", what, got, want)
		}
	}

	code, _ := set("shop", issue, viewer, "resolved")
	expect(http.StatusForbidden, code, "viewer resolves")
	code, _ = set("shop", issue, uuid.Nil, "resolved")
	expect(http.StatusUnauthorized, code, "read key resolves")
	code, _ = set("shop", foreign, editor, "resolved")
	expect(http.StatusNotFound, code, "editor resolves another project's issue")
	var status string
	if err := pool.QueryRow(ctx, `SELECT status FROM issues WHERE id = $1`, issue).Scan(&status); err != nil || status != "unresolved" {
		t.Fatalf("refused requests changed the issue: %q, %v", status, err)
	}

	code, got := set("shop", issue, editor, "resolved")
	expect(http.StatusOK, code, "editor resolves")
	if got.Status != "resolved" || got.ResolvedBy != "Ed Editor" || got.ResolvedAt == nil || time.Since(*got.ResolvedAt) > time.Minute {
		t.Errorf("resolved: %+v", got)
	}
	code, got = set("shop", issue, admin, "ignored")
	expect(http.StatusOK, code, "admin ignores")
	if got.Status != "ignored" || got.IgnoredBy != "Ada Admin" || got.IgnoredAt == nil || got.ResolvedAt != nil || got.ResolvedBy != "" {
		t.Errorf("ignored: %+v", got)
	}
	code, got = set("shop", issue, editor, "unresolved")
	expect(http.StatusOK, code, "editor un-ignores")
	if got.Status != "unresolved" || got.IgnoredAt != nil || got.Regressed {
		t.Errorf("unresolved: %+v", got)
	}

	// Confirming and rejecting a 4xx response Fingerprint needs the respond permission too.
	var response string
	if err := pool.QueryRow(ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, status_code, title, example, server_caused, first_seen, last_seen)
		VALUES ($1, $2, 'aaaaaaaaaaaaaaaa', 1, 'response', 412, '412 Insufficient disk space', 'Insufficient disk space', 'suggested', now(), now()) RETURNING id::text`,
		seed.ProjectID, seed.AppID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	type marked struct {
		Status       string `json:"status"`
		ServerCaused string `json:"server_caused"`
		StatusCode   int    `json:"status_code"`
		Example      string `json:"example"`
		IgnoredBy    string `json:"ignored_by"`
	}
	mark := func(user uuid.UUID, state string) (int, marked) {
		t.Helper()
		b, _ := json.Marshal(map[string]string{"app_id": seed.AppID.String(), "fingerprint": "aaaaaaaaaaaaaaaa", "state": state})
		req, _ := http.NewRequestWithContext(ctx, http.MethodPut, ts.URL+"/api/v1/projects/shop/issues/server-caused", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		if user != uuid.Nil {
			req.Header.Set("X-Test-User", user.String())
		} else {
			req.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var out marked
		if resp.StatusCode == http.StatusOK {
			if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode, out
	}
	code, _ = mark(viewer, "rejected")
	expect(http.StatusForbidden, code, "viewer rejects")
	code, _ = mark(uuid.Nil, "confirmed")
	expect(http.StatusUnauthorized, code, "read key confirms")
	var state string
	if err := pool.QueryRow(ctx, `SELECT server_caused FROM issues WHERE id = $1`, response).Scan(&state); err != nil || state != "suggested" {
		t.Fatalf("refused requests changed the choice: %q, %v", state, err)
	}
	code, m := mark(editor, "rejected")
	expect(http.StatusOK, code, "editor rejects")
	if m.ServerCaused != "rejected" || m.Status != "ignored" || m.IgnoredBy != "Ed Editor" || m.StatusCode != 412 || m.Example != "Insufficient disk space" {
		t.Errorf("rejected: %+v", m)
	}
	code, m = mark(admin, "confirmed")
	expect(http.StatusOK, code, "admin confirms")
	if m.ServerCaused != "confirmed" || m.Status != "unresolved" {
		t.Errorf("confirmed: %+v", m)
	}
}
