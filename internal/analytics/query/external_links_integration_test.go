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
	"strconv"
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
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/testutil"
)

type apiLink struct {
	ID                string  `json:"id"`
	Provider          string  `json:"provider"`
	ExternalID        string  `json:"external_id"`
	URL               string  `json:"url"`
	Title             string  `json:"title"`
	RemoteState       *string `json:"remote_state"`
	RemoteStateReason *string `json:"remote_state_reason"`
	SyncState         *string `json:"sync_state"`
	LastSyncedAt      *string `json:"last_synced_at"`
}

type apiLinks struct {
	Links []apiLink `json:"links"`
}

// TestExternalLinks: people with respond_incidents link URLs to an Incident
// and an Issue and remove them; viewers and the read key only read them.
func TestExternalLinks(t *testing.T) {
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
	editor, viewer := uuid.New(), uuid.New()
	for u, name := range map[uuid.UUID]string{editor: "Ed Editor", viewer: "Vic Viewer"} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name) VALUES ($1, $2, $3)`, u, u.String()+"@example.com", name); err != nil {
			t.Fatal(err)
		}
	}
	client := authz.New(sdb, nil, authz.Options{}, logger, nil)
	if _, err := client.WriteRelationships(ctx, seed.OrgID.String(), []*v1.RelationshipUpdate{
		touch("project", seed.ProjectID.String(), "org", "organization", seed.OrgID.String()),
		orgRoleDefault(seed.ProjectID.String(), "default_editor", seed.OrgID.String(), "member"),
		orgRoleDefault(seed.ProjectID.String(), "default_viewer", seed.OrgID.String(), "viewer"),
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
	query.Register(api, query.NewService(nil, q).WithAlerts(pool, nil, nil).WithIssues(pool), guard)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	openIncident := func(project, app uuid.UUID) int32 {
		alert := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO alert_events (id, rule_id, state, value, started_at) VALUES ($1, NULL, 'triggered', 1, now())`, alert); err != nil {
			t.Fatal(err)
		}
		inc, err := incidents.Open(ctx, q, incidents.Alert{
			ID: alert, Source: incidents.Source{Kind: incidents.SourceRule, ID: uuid.New(), Name: "Cart errors"},
			ProjectID: project, AppID: app, AppName: "Storefront", Environment: "production", StartedAt: time.Now().UTC(),
		})
		if err != nil {
			t.Fatal(err)
		}
		return inc.Ref
	}
	newIssue := func(project, app uuid.UUID, fp string) string {
		var id string
		err := pool.QueryRow(ctx, `INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, title, first_seen, last_seen)
			VALUES ($1, $2, $3, 1, 'exception', 'KeyError: x', now(), now()) RETURNING id::text`, project, app, fp).Scan(&id)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	incRef := openIncident(seed.ProjectID, seed.AppID)
	openIncident(other.ProjectID, other.AppID)
	issue := newIssue(seed.ProjectID, seed.AppID, "0123456789abcdef")
	foreignIssue := newIssue(other.ProjectID, other.AppID, "fedcba9876543210")

	do := func(method, path string, user uuid.UUID, body, out any) int {
		t.Helper()
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, _ := http.NewRequestWithContext(ctx, method, ts.URL+path, rd)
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
		if out != nil && resp.StatusCode/100 == 2 {
			if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode
	}
	expect := func(want, got int, what string) {
		t.Helper()
		if got != want {
			t.Fatalf("%s: status %d, want %d", what, got, want)
		}
	}
	listOf := func(path string, user uuid.UUID) []apiLink {
		t.Helper()
		var l apiLinks
		expect(http.StatusOK, do(http.MethodGet, path, user, nil, &l), "list "+path)
		return l.Links
	}
	urls := func(ls []apiLink) []string {
		out := []string{}
		for _, l := range ls {
			out = append(out, l.URL)
		}
		return out
	}
	sameStrings := func(what string, got []string, want ...string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("%s = %v, want %v", what, got, want)
		}
		for i := range got {
			if got[i] != want[i] {
				t.Fatalf("%s = %v, want %v", what, got, want)
			}
		}
	}

	const gh = "https://github.com/acme/shop/issues/42"
	const other1 = "https://tracker.example.com/T-7"

	// Every target kind: add, list, remove, refusals.
	type target struct {
		name, links  string
		foreignLinks string
		timeline     func() []string
	}
	incidentPath := "/api/v1/projects/shop/incidents/" + strconv.Itoa(int(incRef))
	targets := []target{
		{"incident", incidentPath + "/links", "/api/v1/projects/shop/incidents/" + strconv.Itoa(int(incRef+100)) + "/links", func() []string {
			var inc apiIncident
			expect(http.StatusOK, do(http.MethodGet, incidentPath, viewer, nil, &inc), "get incident")
			return inc.timelineKinds()
		}},
		{"issue", "/api/v1/projects/shop/issues/" + issue + "/links", "/api/v1/projects/shop/issues/" + foreignIssue + "/links", nil},
	}
	for _, tg := range targets {
		t.Run(tg.name, func(t *testing.T) {
			add := func(user uuid.UUID, url, title string) (int, apiLinks) {
				var out apiLinks
				return do(http.MethodPost, tg.links, user, map[string]string{"url": url, "title": title}, &out), out
			}

			// A GitHub URL is recognised, any other http(s) URL is generic.
			code, got := add(editor, gh, "Fix the cart")
			expect(http.StatusOK, code, "editor links a GitHub issue")
			if len(got.Links) != 1 || got.Links[0].Provider != "github" || got.Links[0].ExternalID != "acme/shop#42" ||
				got.Links[0].URL != gh || got.Links[0].Title != "Fix the cart" {
				t.Fatalf("github link: %+v", got.Links)
			}
			l := got.Links[0]
			if l.RemoteState != nil || l.RemoteStateReason != nil || l.SyncState != nil || l.LastSyncedAt != nil {
				t.Errorf("v1 leaves remote state and sync empty: %+v", l)
			}
			code, got = add(editor, other1, "")
			expect(http.StatusOK, code, "editor links a generic URL")
			if len(got.Links) != 2 || got.Links[1].Provider != "generic" || got.Links[1].ExternalID != "" || got.Links[1].URL != other1 {
				t.Fatalf("generic link: %+v", got.Links)
			}
			generic := got.Links[1]

			// Viewers and the read key read, but cannot change.
			sameStrings("viewer reads", urls(listOf(tg.links, viewer)), gh, other1)
			sameStrings("read key reads", urls(listOf(tg.links, uuid.Nil)), gh, other1)
			code, _ = add(viewer, "https://example.com/v", "")
			expect(http.StatusForbidden, code, "viewer links")
			code, _ = add(uuid.Nil, "https://example.com/k", "")
			expect(http.StatusUnauthorized, code, "read key links")
			expect(http.StatusForbidden, do(http.MethodDelete, tg.links+"/"+generic.ID, viewer, nil, nil), "viewer removes")
			expect(http.StatusUnauthorized, do(http.MethodDelete, tg.links+"/"+generic.ID, uuid.Nil, nil, nil), "read key removes")
			sameStrings("refused requests changed nothing", urls(listOf(tg.links, editor)), gh, other1)

			// Invalid URLs, and URLs that are not http or https, are refused.
			for _, bad := range []string{"not a url", "github.com/acme/shop/issues/1", "ftp://example.com/x", "javascript:alert(1)", "file:///etc/passwd", "https://"} {
				code, _ = add(editor, bad, "")
				expect(http.StatusUnprocessableEntity, code, "link "+bad)
			}
			sameStrings("refused URLs stored nothing", urls(listOf(tg.links, editor)), gh, other1)

			// Another project's target is a 404; so is a link the target does not have.
			code, _ = add(editor, "https://example.com/x", "")
			expect(http.StatusOK, code, "editor links again")
			expect(http.StatusNotFound, do(http.MethodDelete, tg.foreignLinks+"/"+generic.ID, editor, nil, nil), "remove through another project's target")
			expect(http.StatusNotFound, do(http.MethodDelete, tg.links+"/"+uuid.NewString(), editor, nil, nil), "remove an unknown link")
			expect(http.StatusNotFound, do(http.MethodPost, tg.foreignLinks, editor, map[string]string{"url": "https://example.com/y"}, nil), "link through another project's target")

			var after apiLinks
			expect(http.StatusOK, do(http.MethodDelete, tg.links+"/"+generic.ID, editor, nil, &after), "editor removes")
			sameStrings("after removal", urls(after.Links), gh, "https://example.com/x")
			sameStrings("list after removal", urls(listOf(tg.links, uuid.Nil)), gh, "https://example.com/x")
			expect(http.StatusNotFound, do(http.MethodDelete, tg.links+"/"+generic.ID, editor, nil, nil), "remove twice")

			if tg.timeline != nil {
				kinds := tg.timeline()
				added, removed := 0, 0
				for _, k := range kinds {
					switch k {
					case "link_added":
						added++
					case "link_removed":
						removed++
					}
				}
				if added != 3 || removed != 1 {
					t.Errorf("timeline = %v, want 3 link_added and 1 link_removed", kinds)
				}
			}
		})
	}

	// The Incident Timeline names who linked what; the detail carries the links.
	var inc struct {
		apiIncident
		Links    []apiLink `json:"links"`
		Timeline []struct {
			Kind    string                 `json:"kind"`
			Actor   struct{ Label string } `json:"actor"`
			Payload map[string]any         `json:"payload"`
		} `json:"timeline"`
	}
	expect(http.StatusOK, do(http.MethodGet, incidentPath, uuid.Nil, nil, &inc), "read key reads the incident")
	sameStrings("incident detail links", urls(inc.Links), gh, "https://example.com/x")
	var first = inc.Timeline[len(inc.Timeline)-4]
	if first.Kind != "link_added" || first.Actor.Label != "Ed Editor" || first.Payload["url"] != gh || first.Payload["title"] != "Fix the cart" || first.Payload["provider"] != "github" {
		t.Errorf("first link_added = %+v", first)
	}
	if last := inc.Timeline[len(inc.Timeline)-1]; last.Kind != "link_removed" || last.Payload["url"] != other1 {
		t.Errorf("link_removed = %+v", last)
	}
}
