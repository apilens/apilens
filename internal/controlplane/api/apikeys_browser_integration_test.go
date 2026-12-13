//go:build integration

package api

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
)

// insertApp adds an app to a project and returns its id.
func (f *keysFixture) insertApp(t *testing.T, project, slug string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO apps (id, project_id, slug, name)
		SELECT $1, id, $2, $2 FROM projects WHERE slug = $3`, id, slug, project); err != nil {
		t.Fatal(err)
	}
	return id
}

// A browser key (ADR 0019): scope rum alone, exactly one app, at least one
// origin, its own prefix. The edge sees the origins; update and rotation keep
// the shape.
func TestBrowserAPIKey(t *testing.T) {
	f := setupKeys(t)
	owner := f.user(t, "rum-owner@example.com")
	f.mustCreate(t, owner, "Acme", "acme")
	f.mustCreateProject(t, owner, "acme", "Shop", "shop")
	web := f.insertApp(t, "shop", "web").String()
	admin := f.insertApp(t, "shop", "admin").String()

	// What is refused on create.
	for name, body := range map[string]map[string]any{
		"no origins":        {"name": "b", "scopes": []string{"rum"}, "app_ids": []string{web}},
		"no app":            {"name": "b", "scopes": []string{"rum"}, "allowed_origins": []string{"https://shop.example.com"}},
		"two apps":          {"name": "b", "scopes": []string{"rum"}, "app_ids": []string{web, admin}, "allowed_origins": []string{"https://shop.example.com"}},
		"with ingest":       {"name": "b", "scopes": []string{"rum", "ingest"}, "app_ids": []string{web}, "allowed_origins": []string{"https://shop.example.com"}},
		"with read":         {"name": "b", "scopes": []string{"rum", "read"}, "app_ids": []string{web}, "allowed_origins": []string{"https://shop.example.com"}},
		"origin with path":  {"name": "b", "scopes": []string{"rum"}, "app_ids": []string{web}, "allowed_origins": []string{"https://shop.example.com/app"}},
		"origin any":        {"name": "b", "scopes": []string{"rum"}, "app_ids": []string{web}, "allowed_origins": []string{"*"}},
		"origins on ingest": {"name": "b", "scopes": []string{"ingest"}, "allowed_origins": []string{"https://shop.example.com"}},
	} {
		if resp := f.createKey(owner, "shop", body); resp.Code < 400 || resp.Code >= 500 {
			t.Errorf("%s: %d %s", name, resp.Code, resp.Body)
		}
	}

	resp := f.createKey(owner, "shop", map[string]any{
		"name": "Storefront", "scopes": []string{"rum"}, "app_ids": []string{web},
		"allowed_origins": []string{"https://Shop.Example.com", "https://*.example.com", "https://shop.example.com"},
	})
	if resp.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", resp.Code, resp.Body)
	}
	c := decode[CreatedAPIKey](t, resp)
	wantOrigins := []string{"https://*.example.com", "https://shop.example.com"}
	if !strings.HasPrefix(c.Key, apikeys.BrowserPrefix) || !slices.Equal(c.Scopes, []string{"rum"}) || c.CanCreateApps ||
		!slices.Equal(c.AppIDs, []string{web}) || !slices.Equal(c.AllowedOrigins, wantOrigins) {
		t.Fatalf("created = %+v", c.APIKey)
	}

	// The edge gets the scope, the app and the origins.
	p, err := f.verifier.Verify(f.ctx, c.Key)
	if err != nil {
		t.Fatal(err)
	}
	if !p.HasScope(apikeys.ScopeRUM) || p.HasScope(apikeys.ScopeIngest) || p.CanCreateApps() || len(p.AppIDs) != 1 ||
		p.AppIDs[0].String() != web || !slices.Equal(p.AllowedOrigins, wantOrigins) {
		t.Fatalf("principal = %+v", p)
	}

	// A server key has no origins.
	server := f.mustCreateKey(t, owner, "shop", "Server", "ingest")
	if server.AllowedOrigins != nil || strings.HasPrefix(server.Key, apikeys.BrowserPrefix) {
		t.Fatalf("server key = %+v", server.APIKey)
	}

	access := func(id string, body map[string]any) (int, APIKey) {
		t.Helper()
		resp := f.api.Put(ProjectsPath+"/shop/api-keys/"+id+"/access", as(owner), body)
		if resp.Code != http.StatusOK {
			return resp.Code, APIKey{}
		}
		return resp.Code, decode[APIKey](t, resp)
	}
	// Omitting allowed_origins keeps them; the app can move.
	if code, k := access(c.ID, map[string]any{"can_create_apps": false, "app_ids": []string{admin}}); code != http.StatusOK ||
		!slices.Equal(k.AppIDs, []string{admin}) || !slices.Equal(k.AllowedOrigins, wantOrigins) || k.CanCreateApps {
		t.Fatalf("move app: %d %+v", code, k)
	}
	// New origins replace the list.
	if code, k := access(c.ID, map[string]any{"can_create_apps": false, "app_ids": []string{admin}, "allowed_origins": []string{"http://localhost:3000"}}); code != http.StatusOK ||
		!slices.Equal(k.AllowedOrigins, []string{"http://localhost:3000"}) {
		t.Fatalf("replace origins: %d %+v", code, k)
	}
	// A browser key keeps exactly one app, never creates apps, and a server key takes no origins.
	for name, tc := range map[string]struct {
		id   string
		body map[string]any
	}{
		"every app":         {c.ID, map[string]any{"can_create_apps": false, "app_ids": nil}},
		"two apps":          {c.ID, map[string]any{"can_create_apps": false, "app_ids": []string{web, admin}}},
		"bad origin":        {c.ID, map[string]any{"can_create_apps": false, "app_ids": []string{admin}, "allowed_origins": []string{"shop.example.com"}}},
		"origins on server": {server.ID, map[string]any{"can_create_apps": true, "app_ids": nil, "allowed_origins": []string{"https://shop.example.com"}}},
	} {
		if code, _ := access(tc.id, tc.body); code < 400 || code >= 500 {
			t.Errorf("update %s: %d", name, code)
		}
	}
	if code, k := access(c.ID, map[string]any{"can_create_apps": true, "app_ids": []string{admin}}); code == http.StatusOK && k.CanCreateApps {
		t.Fatalf("a browser key creates apps: %+v", k)
	}

	// The successor of a rotation is a browser key with the same app and origins.
	r := f.mustRotateKey(t, owner, "shop", c.ID, "24h")
	if !strings.HasPrefix(r.Key, apikeys.BrowserPrefix) || !slices.Equal(r.Scopes, []string{"rum"}) ||
		!slices.Equal(r.AppIDs, []string{admin}) || !slices.Equal(r.AllowedOrigins, []string{"http://localhost:3000"}) {
		t.Fatalf("successor = %+v", r.APIKey)
	}
	f.waitOrigins(t, r.Key, []string{"http://localhost:3000"})

	// The list shows origins on the browser keys only.
	for _, k := range f.listKeys(t, owner, "shop") {
		if browser := slices.Contains(k.Scopes, "rum"); browser != (k.AllowedOrigins != nil) {
			t.Errorf("listed %s: scopes %v origins %v", k.Name, k.Scopes, k.AllowedOrigins)
		}
	}
}

func (f *keysFixture) waitOrigins(t *testing.T, raw string, want []string) {
	t.Helper()
	p, err := f.verifier.Verify(f.ctx, raw)
	if err != nil || !slices.Equal(p.AllowedOrigins, want) {
		t.Fatalf("edge origins = %v, %v; want %v", p.AllowedOrigins, err, want)
	}
}
