//go:build integration

package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/usercontext"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/repoconn"
	"github.com/apilens/apilens/internal/repoconn/githubfake"
	"github.com/apilens/apilens/internal/sourcelinks"
)

const (
	rcInstanceAdminEmail = "root@example.com"
	rcUIURL              = "https://console.example.com"
)

// rcClock is a clock tests move forward.
type rcClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *rcClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *rcClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// rcFixture is the access fixture with the Repository connection endpoints
// mounted over a fake GitHub.
type rcFixture struct {
	*accessFixture
	gh    *githubfake.Server
	svc   *repoconn.Service
	clock *rcClock
	logs  *bytes.Buffer
	root  uuid.UUID
	app   uuid.UUID
	// bodies are every response body served, checked for secrets at the end.
	bodies []string
}

func setupRepoconn(t *testing.T) *rcFixture {
	t.Helper()
	f := setupAccess(t)
	gh := githubfake.New(t)
	clock := &rcClock{now: time.Now()}
	gh.Now = clock.Now
	logs := &bytes.Buffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	svc := repoconn.New(f.pool, f.sealer, audit.New(f.pool), logger, repoconn.Options{Now: clock.Now})
	admins := repoconn.NewAdmins(f.pool, []string{strings.ToUpper(rcInstanceAdminEmail)})
	guard := authz.NewGuard(f.authz, authz.NewPGResolver(f.pool), authz.GuardOptions{}, logger)
	NewRepositoryConnections(svc, guard, admins, rcUIURL, logger).Register(f.api)
	NewContext(usercontext.New(f.pool, f.authz), logger).WithInstanceAdmins(admins).Register(f.api)

	rc := &rcFixture{accessFixture: f, gh: gh, svc: svc, clock: clock, logs: logs, root: f.user(t, rcInstanceAdminEmail)}
	if err := f.pool.QueryRow(f.ctx, `SELECT id FROM apps WHERE project_id = $1 AND slug = 'shop'`, f.project).Scan(&rc.app); err != nil {
		t.Fatal(err)
	}
	return rc
}

func (f *rcFixture) get(user uuid.UUID, path string) (int, string) {
	resp := f.api.Get(path, as(user))
	f.bodies = append(f.bodies, resp.Body.String())
	return resp.Code, resp.Body.String()
}

func (f *rcFixture) send(method string, user uuid.UUID, path string, body any) (int, string) {
	var args []any
	if user != uuid.Nil {
		args = append(args, as(user))
	}
	if body != nil {
		args = append(args, body)
	}
	resp := f.api.Do(method, path, args...)
	f.bodies = append(f.bodies, resp.Body.String())
	return resp.Code, resp.Body.String()
}

func (f *rcFixture) expect(t *testing.T, what string, got int, body string, want int, code string) {
	t.Helper()
	if got != want {
		t.Fatalf("%s: %d %s, want %d", what, got, body, want)
	}
	if code != "" {
		var p problem
		if err := json.Unmarshal([]byte(body), &p); err != nil || p.Code != code {
			t.Fatalf("%s: %s, want code %s", what, body, code)
		}
	}
}

func jsonOf[T any](t *testing.T, body string) T {
	t.Helper()
	var v T
	if err := json.Unmarshal([]byte(body), &v); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	return v
}

// createApp runs the manifest flow as the instance admin.
func (f *rcFixture) createApp(t *testing.T) GitHubAppBody {
	t.Helper()
	code, body := f.send(http.MethodPost, f.root, InstanceGitHubAppManifestPath, map[string]any{"base_url": f.gh.URL})
	f.expect(t, "start manifest", code, body, http.StatusOK, "")
	start := jsonOf[struct {
		PostURL string `json:"post_url"`
	}](t, body)
	u, err := url.Parse(start.PostURL)
	if err != nil || u.Query().Get("state") == "" {
		t.Fatalf("post_url = %q", start.PostURL)
	}
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppPath, map[string]any{"code": f.gh.ManifestCode(), "state": u.Query().Get("state")})
	f.expect(t, "create app", code, body, http.StatusCreated, "")
	return jsonOf[GitHubAppBody](t, body)
}

// install runs the installation redirect for org as user and returns the
// state GitHub would send back.
func (f *rcFixture) installState(t *testing.T, user uuid.UUID, org string) string {
	t.Helper()
	code, body := f.get(user, OrgsPath+"/"+org+"/repository-connection")
	f.expect(t, "get connection", code, body, http.StatusOK, "")
	st := jsonOf[RepositoryConnectionState](t, body)
	if st.InstallURL == nil {
		t.Fatalf("no install url: %s", body)
	}
	u, err := url.Parse(*st.InstallURL)
	if err != nil || !strings.HasPrefix(*st.InstallURL, f.gh.URL+"/apps/"+f.gh.Slug+"/installations/new?state="+org+".") {
		t.Fatalf("install url = %q", *st.InstallURL)
	}
	return u.Query().Get("state")
}

func TestRepositoryConnectionFlow(t *testing.T) {
	f := setupRepoconn(t)
	owner, admin, member, viewer, stranger := f.users["owner"], f.users["admin"], f.users["member"], f.users["viewer"], f.users["stranger"]
	connPath := OrgsPath + "/acme/repository-connection"

	// With nobody listed (or someone else), the page is hidden and the
	// owner is not an instance admin: 403 on every instance operation.
	for _, c := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, InstanceGitHubAppPath, nil},
		{http.MethodPost, InstanceGitHubAppManifestPath, map[string]any{"base_url": f.gh.URL}},
		{http.MethodPost, InstanceGitHubAppPath, map[string]any{"code": "x", "state": "y"}},
	} {
		for _, u := range []uuid.UUID{owner, admin, member, stranger} {
			code, body := f.send(c.method, u, c.path, c.body)
			f.expect(t, c.method+" "+c.path, code, body, http.StatusForbidden, "forbidden")
		}
	}
	if uc := f.userContext(t, owner); uc.InstanceAdmin {
		t.Fatal("owner not in identity.instance_admins is an instance admin")
	}
	if uc := f.userContext(t, f.root); !uc.InstanceAdmin {
		t.Fatal("listed email is not an instance admin")
	}

	// The org admin sees the setup gap: the App is not created.
	code, body := f.get(admin, connPath)
	f.expect(t, "get before app", code, body, http.StatusOK, "")
	if st := jsonOf[RepositoryConnectionState](t, body); st.GitHubApp.Created || st.InstallURL != nil || st.Connection != nil {
		t.Fatalf("before app = %+v", st)
	}
	code, body = f.send(http.MethodPost, admin, connPath+"/github", map[string]any{"installation_id": 1, "code": "x", "state": "acme.x"})
	f.expect(t, "connect before app", code, body, http.StatusConflict, "github_app_not_created")

	// Manifest flow: webhooks are off, the App only reads contents.
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppManifestPath, map[string]any{"base_url": "ftp://github.example.com"})
	f.expect(t, "bad base url", code, body, http.StatusBadRequest, "invalid_request")
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppManifestPath, map[string]any{"base_url": f.gh.URL + "/"})
	f.expect(t, "start manifest", code, body, http.StatusOK, "")
	start := jsonOf[struct {
		PostURL  string `json:"post_url"`
		Manifest string `json:"manifest"`
	}](t, body)
	if !strings.HasPrefix(start.PostURL, f.gh.URL+"/settings/apps/new?state=") {
		t.Fatalf("post_url = %q", start.PostURL)
	}
	mf := jsonOf[struct {
		Hook struct {
			Active bool `json:"active"`
		} `json:"hook_attributes"`
		Perms     map[string]string `json:"default_permissions"`
		Redirect  string            `json:"redirect_url"`
		Setup     string            `json:"setup_url"`
		OAuth     bool              `json:"request_oauth_on_install"`
		Callbacks []string          `json:"callback_urls"`
	}](t, start.Manifest)
	// The installing admin authorizes the App as their GitHub user, which
	// proves they can reach the installation; GitHub then skips setup_url.
	if mf.Hook.Active || mf.Perms["contents"] != "read" || len(mf.Perms) != 2 || mf.Redirect != rcUIURL+"/settings/github-app" ||
		!mf.OAuth || len(mf.Callbacks) != 1 || mf.Callbacks[0] != rcUIURL+"/github/installed" || mf.Setup != "" {
		t.Fatalf("manifest = %s", start.Manifest)
	}
	state := mustQuery(t, start.PostURL, "state")

	// A state is bound to the admin it was issued to, and a code to GitHub.
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppPath, map[string]any{"code": "unknown-code", "state": state})
	f.expect(t, "unknown code", code, body, http.StatusBadRequest, "invalid_request")
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppPath, map[string]any{"code": f.gh.ManifestCode(), "state": "garbage"})
	f.expect(t, "bad state", code, body, http.StatusBadRequest, "invalid_state")
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppPath, map[string]any{"code": f.gh.ManifestCode(), "state": state})
	f.expect(t, "create app", code, body, http.StatusCreated, "")
	app := jsonOf[GitHubAppBody](t, body)
	if !app.Created || app.BaseURL != f.gh.URL || app.AppID != f.gh.AppID || app.Slug != f.gh.Slug {
		t.Fatalf("app = %+v", app)
	}
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppManifestPath, map[string]any{"base_url": f.gh.URL})
	f.expect(t, "start twice", code, body, http.StatusConflict, "github_app_exists")
	code, body = f.send(http.MethodPost, f.root, InstanceGitHubAppPath, map[string]any{"code": f.gh.ManifestCode(), "state": state})
	f.expect(t, "create twice", code, body, http.StatusConflict, "github_app_exists")

	// The key, the webhook secret and the client secret are stored sealed, and only there.
	var keyEnc, secretEnc, clientSecretEnc []byte
	if err := f.pool.QueryRow(f.ctx, `SELECT private_key_enc, webhook_secret_enc, client_secret_enc FROM github_apps`).Scan(&keyEnc, &secretEnc, &clientSecretEnc); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(keyEnc, []byte("PRIVATE KEY")) || bytes.Contains(secretEnc, []byte(f.gh.WebhookSecret)) || bytes.Contains(clientSecretEnc, []byte(f.gh.ClientSecret)) {
		t.Fatal("secret stored in the clear")
	}
	if pem, err := f.sealer.Open(keyEnc, []byte("github_app:private_key")); err != nil || string(pem) != f.gh.PEM {
		t.Fatalf("private key does not round-trip: %v", err)
	}
	if s, err := f.sealer.Open(secretEnc, []byte("github_app:webhook_secret")); err != nil || string(s) != f.gh.WebhookSecret {
		t.Fatalf("webhook secret does not round-trip: %v", err)
	}
	code, body = f.get(f.root, InstanceGitHubAppPath)
	f.expect(t, "get app", code, body, http.StatusOK, "")
	if got := jsonOf[GitHubAppBody](t, body); !got.Created || got.Slug != f.gh.Slug {
		t.Fatalf("get app = %+v", got)
	}

	// Connecting: only an organization admin, with a state issued to them
	// for this organization, for an installation of this App.
	f.gh.Install(77, "acme-gh",
		githubfake.Repo{FullName: "acme/shop", Private: true}, githubfake.Repo{FullName: "acme/api"}, githubfake.Repo{FullName: "acme/web"})
	code, body = f.get(member, connPath)
	f.expect(t, "member get", code, body, http.StatusForbidden, "forbidden")
	code, body = f.get(viewer, connPath)
	f.expect(t, "viewer get", code, body, http.StatusForbidden, "forbidden")
	code, body = f.get(stranger, connPath)
	f.expect(t, "stranger get", code, body, http.StatusNotFound, "not_found")
	adminState := f.installState(t, admin, "acme")
	connect := func(user uuid.UUID, installation int64, ghCode, st string) (int, string) {
		return f.send(http.MethodPost, user, connPath+"/github", map[string]any{"installation_id": installation, "code": ghCode, "state": st})
	}
	code, body = connect(member, 77, f.gh.UserCode(77), adminState)
	f.expect(t, "member connects", code, body, http.StatusForbidden, "forbidden")
	code, body = connect(owner, 77, f.gh.UserCode(77), adminState)
	f.expect(t, "state of another admin", code, body, http.StatusBadRequest, "invalid_state")
	code, body = connect(admin, 77, f.gh.UserCode(77), "acme.garbage")
	f.expect(t, "garbled state", code, body, http.StatusBadRequest, "invalid_state")
	code, body = connect(admin, 999, f.gh.UserCode(999), adminState)
	f.expect(t, "unknown installation", code, body, http.StatusUnprocessableEntity, "installation_not_found")
	code, body = connect(admin, 77, "unknown-code", adminState)
	f.expect(t, "user authorization GitHub does not know", code, body, http.StatusBadRequest, "invalid_request")
	// The admin's GitHub user cannot reach installation 77 (it belongs to
	// someone else's account): it cannot be claimed.
	code, body = connect(admin, 77, f.gh.UserCode(), adminState)
	f.expect(t, "installation the admin's GitHub user cannot access", code, body, http.StatusUnprocessableEntity, "installation_not_found")
	code, body = connect(admin, 77, f.gh.UserCode(77), adminState)
	f.expect(t, "connect", code, body, http.StatusCreated, "")
	conn := jsonOf[RepositoryConnectionBody](t, body)
	if conn.Kind != "github" || conn.InstallationID != 77 || conn.AccountLogin != "acme-gh" || conn.Status != "active" || conn.BaseURL != f.gh.URL {
		t.Fatalf("connection = %+v", conn)
	}

	// Another organization cannot claim the same installation.
	f.mustCreate(t, stranger, "Elsewhere", "elsewhere")
	code, body = f.send(http.MethodPost, stranger, OrgsPath+"/elsewhere/repository-connection/github", map[string]any{"installation_id": 77, "code": f.gh.UserCode(77), "state": f.installState(t, stranger, "elsewhere")})
	f.expect(t, "installation taken", code, body, http.StatusConflict, "installation_taken")

	code, body = f.get(owner, connPath)
	f.expect(t, "get connection", code, body, http.StatusOK, "")
	if st := jsonOf[RepositoryConnectionState](t, body); st.Connection == nil || st.Connection.Status != "active" || !st.GitHubApp.Created {
		t.Fatalf("state = %+v", st)
	}

	// An app picks its repository from the connection: project admins only.
	f.grant(t, "member2", "admin")
	listPath := strings.Replace(AppConnectedRepositoriesPath, "{id}", f.app.String(), 1)
	pickPath := strings.Replace(AppConnectedRepositoryPath, "{id}", f.app.String(), 1)
	pick := func(user uuid.UUID, repo string) (int, string) {
		return f.send(http.MethodPut, user, pickPath, map[string]any{"repository": repo})
	}
	for _, c := range []struct {
		name string
		user uuid.UUID
		want int
	}{
		{"member (editor)", member, http.StatusForbidden}, {"viewer", viewer, http.StatusForbidden}, {"stranger", f.users["stranger"], http.StatusNotFound},
	} {
		code, body := f.get(c.user, listPath)
		f.expect(t, c.name+" list", code, body, c.want, "")
		code, body = pick(c.user, "acme/shop")
		f.expect(t, c.name+" pick", code, body, c.want, "")
	}
	code, body = f.get(f.users["member2"], listPath)
	f.expect(t, "project admin list", code, body, http.StatusOK, "")
	listed := jsonOf[AppRepositoriesBody](t, body)
	var names []string
	for _, r := range listed.Repositories {
		names = append(names, r.FullName)
	}
	if listed.Connection != "active" || listed.Selected != nil || strings.Join(names, ",") != "acme/api,acme/shop,acme/web" {
		t.Fatalf("listed = %+v", listed)
	}
	code, body = pick(f.users["member2"], "evil/other")
	f.expect(t, "repository not granted", code, body, http.StatusUnprocessableEntity, "repository_not_connected")
	code, body = pick(f.users["member2"], "acme/shop")
	f.expect(t, "project admin picks", code, body, http.StatusOK, "")
	if got := jsonOf[AppRepositoriesBody](t, body); got.Selected == nil || *got.Selected != "acme/shop" {
		t.Fatalf("picked = %+v", got)
	}
	tpl, err := sourcelinks.Load(f.ctx, f.pool, f.app, "abc123")
	if err != nil || tpl.Repository != f.gh.URL+"/acme/shop" {
		t.Fatalf("links repository = %q, %v; want the connected repository", tpl.Repository, err)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'app_settings.updated' AND changes->'next'->>'connected_repository' = 'acme/shop'`); n != 1 {
		t.Fatalf("pick audit events = %d", n)
	}

	// Removing it needs an organization admin and takes the picks with it.
	code, body = f.send(http.MethodDelete, f.users["member2"], connPath, nil)
	f.expect(t, "project admin removes", code, body, http.StatusForbidden, "forbidden")
	code, body = f.send(http.MethodDelete, admin, connPath, nil)
	f.expect(t, "remove", code, body, http.StatusNoContent, "")
	code, body = f.send(http.MethodDelete, admin, connPath, nil)
	f.expect(t, "remove twice", code, body, http.StatusConflict, "repository_connection_not_found")
	code, body = f.get(owner, connPath)
	f.expect(t, "get after remove", code, body, http.StatusOK, "")
	if st := jsonOf[RepositoryConnectionState](t, body); st.Connection != nil {
		t.Fatalf("connection after remove = %+v", st.Connection)
	}
	tpl, err = sourcelinks.Load(f.ctx, f.pool, f.app, "abc123")
	if err != nil || tpl.Repository != "" {
		t.Fatalf("links repository after remove = %q, %v", tpl.Repository, err)
	}
	code, body = pick(f.users["member2"], "acme/shop")
	f.expect(t, "pick without connection", code, body, http.StatusConflict, "repository_connection_not_found")
	for _, event := range []string{"github_app.created", "repository_connection.created", "repository_connection.removed"} {
		if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = $1`, event); n < 1 {
			t.Errorf("no %s audit event", event)
		}
	}

	f.assertNoSecrets(t)
}

func mustQuery(t *testing.T, raw, key string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Query().Get(key)
}

// assertNoSecrets checks nothing served or logged carries the App's key,
// webhook secret or an installation token.
func (f *rcFixture) assertNoSecrets(t *testing.T) {
	t.Helper()
	secrets := []string{f.gh.WebhookSecret, f.gh.ClientSecret, "PRIVATE KEY", "ghs_", "ghu_", strings.TrimSpace(strings.Split(f.gh.PEM, "\n")[1])}
	haystacks := append([]string{f.logs.String()}, f.bodies...)
	for _, h := range haystacks {
		for _, s := range secrets {
			if strings.Contains(h, s) {
				t.Fatalf("%q leaked into: %.300s", s, h)
			}
		}
	}
}

func TestInstallationTokens(t *testing.T) {
	f := setupRepoconn(t)
	admin := f.users["admin"]
	f.createApp(t)
	f.gh.PageSize = 2
	f.gh.Install(5, "acme-gh",
		githubfake.Repo{FullName: "acme/e"}, githubfake.Repo{FullName: "acme/b"}, githubfake.Repo{FullName: "acme/d"},
		githubfake.Repo{FullName: "acme/a"}, githubfake.Repo{FullName: "acme/c"})
	code, body := f.send(http.MethodPost, admin, OrgsPath+"/acme/repository-connection/github", map[string]any{"installation_id": 5, "code": f.gh.UserCode(5), "state": f.installState(t, admin, "acme")})
	f.expect(t, "connect", code, body, http.StatusCreated, "")
	org := uuid.MustParse(f.org.String())

	// Tokens are fetched on demand and reused while they last; the list
	// follows GitHub's paging.
	repos, err := f.svc.Repositories(f.ctx, org)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, r := range repos {
		names = append(names, r.FullName)
	}
	if strings.Join(names, ",") != "acme/a,acme/b,acme/c,acme/d,acme/e" {
		t.Fatalf("repositories = %v", names)
	}
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatal(err)
	}
	if n := f.gh.Minted(); n != 1 {
		t.Fatalf("tokens minted after two listings = %d, want 1 (reused)", n)
	}

	// A token past its hour is replaced without the caller noticing.
	f.clock.Advance(time.Hour)
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
	if n := f.gh.Minted(); n != 2 {
		t.Fatalf("tokens minted after expiry = %d, want 2", n)
	}

	// So is one GitHub refuses earlier than it said.
	f.gh.RejectTokens()
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatalf("after rejection: %v", err)
	}
	if n := f.gh.Minted(); n != 3 {
		t.Fatalf("tokens minted after rejection = %d, want 3", n)
	}

	// An uninstalled App breaks the connection: it shows so, and reads fail
	// with ErrBroken instead of a generic error.
	f.gh.Revoke(5)
	connPath := OrgsPath + "/acme/repository-connection"
	code, body = f.get(admin, connPath)
	f.expect(t, "get after revoke", code, body, http.StatusOK, "")
	st := jsonOf[RepositoryConnectionState](t, body)
	if st.Connection == nil || st.Connection.Status != "broken" || st.Connection.BrokenAt == nil {
		t.Fatalf("connection after revoke = %+v", st.Connection)
	}
	if _, err := f.svc.Repositories(f.ctx, org); !errors.Is(err, repoconn.ErrBroken) {
		t.Fatalf("repositories on a revoked installation = %v, want ErrBroken", err)
	}
	listPath := strings.Replace(AppConnectedRepositoriesPath, "{id}", f.app.String(), 1)
	code, body = f.get(admin, listPath)
	f.expect(t, "app list on broken", code, body, http.StatusOK, "")
	if got := jsonOf[AppRepositoriesBody](t, body); got.Connection != "broken" || len(got.Repositories) != 0 {
		t.Fatalf("app list on broken = %+v", got)
	}
	code, body = f.send(http.MethodPut, admin, strings.Replace(AppConnectedRepositoryPath, "{id}", f.app.String(), 1), map[string]any{"repository": "acme/a"})
	f.expect(t, "pick on broken", code, body, http.StatusConflict, "repository_connection_broken")

	// Reinstalling makes it work again.
	f.gh.Install(5, "acme-gh", githubfake.Repo{FullName: "acme/a"})
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatalf("after reinstall: %v", err)
	}
	if c, err := f.svc.Connection(f.ctx, org); err != nil || c.Status != "active" {
		t.Fatalf("connection after reinstall = %+v, %v", c, err)
	}
	f.assertNoSecrets(t)
}
