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
	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/suspects"
	"github.com/apilens/apilens/internal/testutil"
)

// TestAppRepositorySettings: an app inherits the project's repository until it
// sets its own; only project admins change the repository and the path
// mapping (against a real SpiceDB), and a change is audited as app settings.
func TestAppRepositorySettings(t *testing.T) {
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
	admin, editor, viewer := uuid.New(), uuid.New(), uuid.New()
	for i, u := range []uuid.UUID{admin, editor, viewer} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES ($1, $2)`, u, []string{"a@example.com", "e@example.com", "v@example.com"}[i]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE projects SET repository_url = 'https://github.com/acme/monorepo' WHERE id = $1`, seed.ProjectID); err != nil {
		t.Fatal(err)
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
	query.Register(api, query.NewService(nil, q).WithAudit(pool, audit.New(pool)).WithPathMappingCheck(mismatchEverywhere{}), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	do := func(method, path string, user uuid.UUID, body any, out any) int {
		t.Helper()
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, _ := http.NewRequestWithContext(ctx, method, ts.URL+path, rd)
		req.Header.Set("X-Test-User", user.String())
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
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
	type settings struct {
		RepositoryURL          *string `json:"repository_url"`
		EffectiveRepositoryURL *string `json:"effective_repository_url"`
		PathFrom               string  `json:"path_from"`
		PathTo                 string  `json:"path_to"`
		PathCheck              *struct {
			State  string `json:"state"`
			Reason string `json:"reason"`
		} `json:"path_check"`
	}
	settingsPath := "/api/v1/apps/" + seed.AppID.String() + "/settings?project=shop"
	repoPath := "/api/v1/apps/" + seed.AppID.String() + "/repository"
	eq := func(p *string, want string) bool { return (p == nil && want == "") || (p != nil && *p == want) }

	// An app in a monorepo inherits the project's repository.
	var got settings
	if code := do(http.MethodGet, settingsPath, viewer, nil, &got); code != 200 || got.RepositoryURL != nil ||
		!eq(got.EffectiveRepositoryURL, "https://github.com/acme/monorepo") || got.PathFrom != "" || got.PathTo != "" {
		t.Fatalf("inherited = %d %+v", code, got)
	}

	// Only project admins write: an editor can't, a viewer can't.
	body := map[string]any{"repository_url": "https://gitlab.com/acme/ledger", "path_from": "/app/", "path_to": "services/ledger/"}
	for name, u := range map[string]uuid.UUID{"editor": editor, "viewer": viewer} {
		if code := do(http.MethodPut, repoPath, u, body, nil); code != http.StatusForbidden {
			t.Fatalf("%s write = %d, want 403", name, code)
		}
	}
	if code := do(http.MethodPut, repoPath, uuid.New(), body, nil); code != http.StatusNotFound {
		t.Fatalf("stranger write = %d, want 404", code)
	}
	if code := do(http.MethodGet, settingsPath, viewer, nil, &got); code != 200 || got.RepositoryURL != nil {
		t.Fatalf("after refused writes = %d %+v", code, got)
	}

	// An app with its own repository overrides the project's.
	if code := do(http.MethodPut, repoPath, admin, body, &got); code != 200 ||
		!eq(got.RepositoryURL, "https://gitlab.com/acme/ledger") || !eq(got.EffectiveRepositoryURL, "https://gitlab.com/acme/ledger") ||
		got.PathFrom != "/app/" || got.PathTo != "services/ledger/" {
		t.Fatalf("admin write = %d %+v", code, got)
	}
	// Saving checks the mapping against the connected repository and says so.
	if got.PathCheck == nil || got.PathCheck.State != "mismatch" || got.PathCheck.Reason == "" {
		t.Fatalf("path check = %+v, want the mismatch reported on save", got.PathCheck)
	}
	var changes []byte
	if err := pool.QueryRow(ctx, `SELECT changes FROM audit_events WHERE event = $1 AND target_id = $2 ORDER BY id DESC LIMIT 1`,
		string(audit.AppSettingsUpdated), seed.AppID.String()).Scan(&changes); err != nil {
		t.Fatalf("audit: %v", err)
	}
	var c struct{ Previous, Next map[string]any }
	if err := json.Unmarshal(changes, &c); err != nil || c.Previous["repository_url"] != nil || c.Next["repository_url"] != "https://gitlab.com/acme/ledger" ||
		c.Next["path_from"] != "/app/" {
		t.Fatalf("audit changes = %s (%v)", changes, err)
	}

	// The link is checked; a rejected one changes nothing.
	for _, bad := range []string{"http://gitlab.com/acme/ledger", "https://user:pw@gitlab.com/acme/ledger", "https://gitlab.com/acme"} {
		if code := do(http.MethodPut, repoPath, admin, map[string]any{"repository_url": bad}, nil); code != http.StatusUnprocessableEntity && code != http.StatusBadRequest {
			t.Fatalf("%q = %d, want a validation error", bad, code)
		}
	}

	// An empty repository goes back to the project's.
	if code := do(http.MethodPut, repoPath, admin, map[string]any{"repository_url": ""}, &got); code != 200 ||
		got.RepositoryURL != nil || !eq(got.EffectiveRepositoryURL, "https://github.com/acme/monorepo") || got.PathFrom != "" {
		t.Fatalf("cleared = %d %+v", code, got)
	}
}

// mismatchEverywhere is a path mapping check that finds no frame file.
type mismatchEverywhere struct{}

func (mismatchEverywhere) CheckPathMapping(context.Context, uuid.UUID) (*suspects.PathCheck, error) {
	return &suspects.PathCheck{State: suspects.PathMismatch, Reason: "frames don't match this mapping", File: "src/a.py", Commit: "abc123"}, nil
}
