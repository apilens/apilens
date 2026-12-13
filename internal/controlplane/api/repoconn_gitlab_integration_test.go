//go:build integration

package api

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/repoconn"
	"github.com/apilens/apilens/internal/repoconn/gitlabfake"
	"github.com/apilens/apilens/internal/sourcelinks"
)

const glRedirectURI = rcUIURL + "/gitlab/authorized"

// setupGitLab is the Repository connection fixture with a fake GitLab whose
// OAuth application is registered with the console's redirect URI.
func setupGitLab(t *testing.T) (*rcFixture, *gitlabfake.Server) {
	t.Helper()
	f := setupRepoconn(t)
	gl := gitlabfake.New(t)
	gl.Now = f.clock.Now
	gl.RedirectURI = glRedirectURI
	gl.AddProject(gitlabfake.Project{Path: "acme/backend/shop", Private: true})
	gl.AddProject(gitlabfake.Project{Path: "acme/api"})
	gl.AddProject(gitlabfake.Project{Path: "acme/web"})
	return f, gl
}

// authorizeGitLab asks for the GitLab authorize URL as user for org and
// returns the state GitLab would redirect back with.
func (f *rcFixture) authorizeGitLab(t *testing.T, gl *gitlabfake.Server, user uuid.UUID, org string) string {
	t.Helper()
	code, body := f.send(http.MethodPost, user, OrgsPath+"/"+org+"/repository-connection/gitlab/authorize",
		map[string]any{"base_url": gl.URL, "application_id": gl.ClientID, "secret": gl.ClientSecret})
	f.expect(t, "authorize gitlab", code, body, http.StatusOK, "")
	out := jsonOf[GitLabAuthorizeBody](t, body)
	u, err := url.Parse(out.AuthorizeURL)
	if err != nil || !strings.HasPrefix(out.AuthorizeURL, gl.URL+"/oauth/authorize?") {
		t.Fatalf("authorize_url = %q", out.AuthorizeURL)
	}
	q := u.Query()
	if q.Get("client_id") != gl.ClientID || q.Get("redirect_uri") != glRedirectURI || q.Get("response_type") != "code" || q.Get("scope") != "read_api" || !strings.HasPrefix(q.Get("state"), org+".") {
		t.Fatalf("authorize_url query = %v", q)
	}
	if strings.Contains(out.AuthorizeURL, gl.ClientSecret) {
		t.Fatal("the application secret is in the authorize URL")
	}
	if _, id, _ := strings.Cut(q.Get("state"), "."); len(id) > 64 {
		t.Fatalf("state %q carries more than an opaque id", q.Get("state"))
	}
	return q.Get("state")
}

func (f *rcFixture) connectGitLab(t *testing.T, gl *gitlabfake.Server, user uuid.UUID, org string) RepositoryConnectionBody {
	t.Helper()
	state := f.authorizeGitLab(t, gl, user, org)
	code, body := f.send(http.MethodPost, user, OrgsPath+"/"+org+"/repository-connection/gitlab", map[string]any{"code": gl.AuthorizationCode(), "state": state})
	f.expect(t, "connect gitlab", code, body, http.StatusCreated, "")
	return jsonOf[RepositoryConnectionBody](t, body)
}

func (f *rcFixture) assertNoGitLabSecrets(t *testing.T, gl *gitlabfake.Server) {
	t.Helper()
	for _, h := range append([]string{f.logs.String()}, f.bodies...) {
		for _, s := range []string{gl.ClientSecret, "glat-", "glrt-"} {
			if strings.Contains(h, s) {
				t.Fatalf("%q leaked into: %.300s", s, h)
			}
		}
	}
}

// TestGitLabConnectionFlow: an organization admin connects GitLab through
// their own OAuth application, a project admin picks a GitLab project, and
// the credentials are stored sealed.
func TestGitLabConnectionFlow(t *testing.T) {
	f, gl := setupGitLab(t)
	owner, admin, member := f.users["owner"], f.users["admin"], f.users["member"]
	connPath := OrgsPath + "/acme/repository-connection"

	// The page tells the admin which redirect URI to register; no GitHub App
	// is needed for GitLab.
	code, body := f.get(admin, connPath)
	f.expect(t, "get", code, body, http.StatusOK, "")
	if st := jsonOf[RepositoryConnectionState](t, body); st.GitLabRedirectURI != glRedirectURI || st.Connection != nil {
		t.Fatalf("state = %+v", st)
	}

	authorize := func(user uuid.UUID, in map[string]any) (int, string) {
		return f.send(http.MethodPost, user, connPath+"/gitlab/authorize", in)
	}
	good := map[string]any{"base_url": gl.URL, "application_id": gl.ClientID, "secret": gl.ClientSecret}
	code, body = authorize(member, good)
	f.expect(t, "member authorizes", code, body, http.StatusForbidden, "forbidden")
	code, body = authorize(admin, map[string]any{"base_url": "ftp://gitlab.example.com", "application_id": gl.ClientID, "secret": gl.ClientSecret})
	f.expect(t, "bad base url", code, body, http.StatusBadRequest, "invalid_request")

	state := f.authorizeGitLab(t, gl, admin, "acme")
	connect := func(user uuid.UUID, code, st string) (int, string) {
		return f.send(http.MethodPost, user, connPath+"/gitlab", map[string]any{"code": code, "state": st})
	}
	code, body = connect(member, gl.AuthorizationCode(), state)
	f.expect(t, "member connects", code, body, http.StatusForbidden, "forbidden")
	code, body = connect(owner, gl.AuthorizationCode(), state)
	f.expect(t, "state of another admin", code, body, http.StatusBadRequest, "invalid_state")
	code, body = connect(admin, "unknown-code", state)
	f.expect(t, "unknown code", code, body, http.StatusBadRequest, "invalid_request")
	stale := f.authorizeGitLab(t, gl, admin, "acme")
	f.clock.Advance(61 * time.Minute)
	code, body = connect(admin, gl.AuthorizationCode(), stale)
	f.expect(t, "state older than an hour", code, body, http.StatusBadRequest, "invalid_state")
	state = f.authorizeGitLab(t, gl, admin, "acme")
	code, body = connect(admin, gl.AuthorizationCode(), state)
	f.expect(t, "connect", code, body, http.StatusCreated, "")
	conn := jsonOf[RepositoryConnectionBody](t, body)
	code, body = connect(admin, gl.AuthorizationCode(), state)
	f.expect(t, "state used again", code, body, http.StatusBadRequest, "invalid_state")
	if n := f.count(t, `SELECT count(*) FROM gitlab_pending_authorizations WHERE org_id = $1`, f.org); n != 0 {
		t.Fatalf("%d pending authorizations left after connecting", n)
	}
	if conn.Kind != "gitlab" || conn.BaseURL != gl.URL || conn.AccountLogin != gl.Username || conn.Status != "active" {
		t.Fatalf("connection = %+v", conn)
	}

	// The application secret and both tokens are stored sealed.
	var secretEnc, accessEnc, refreshEnc []byte
	if err := f.pool.QueryRow(f.ctx, `SELECT client_secret_enc, access_token_enc, refresh_token_enc FROM gitlab_credentials WHERE org_id = $1`, f.org).Scan(&secretEnc, &accessEnc, &refreshEnc); err != nil {
		t.Fatal(err)
	}
	for _, enc := range [][]byte{secretEnc, accessEnc, refreshEnc} {
		if s := string(enc); strings.Contains(s, gl.ClientSecret) || strings.Contains(s, "glat-") || strings.Contains(s, "glrt-") {
			t.Fatal("a GitLab credential is stored in the clear")
		}
	}

	code, body = f.get(owner, connPath)
	f.expect(t, "get connection", code, body, http.StatusOK, "")
	if st := jsonOf[RepositoryConnectionState](t, body); st.Connection == nil || st.Connection.Kind != "gitlab" || st.Connection.Status != "active" {
		t.Fatalf("state = %+v", st)
	}

	// A project admin picks a GitLab project, nested groups included.
	f.grant(t, "member2", "admin")
	listPath := strings.Replace(AppConnectedRepositoriesPath, "{id}", f.app.String(), 1)
	code, body = f.get(f.users["member2"], listPath)
	f.expect(t, "list", code, body, http.StatusOK, "")
	listed := jsonOf[AppRepositoriesBody](t, body)
	var names []string
	for _, r := range listed.Repositories {
		names = append(names, r.FullName)
	}
	if listed.Connection != "active" || strings.Join(names, ",") != "acme/api,acme/backend/shop,acme/web" || !listed.Repositories[1].Private || listed.Repositories[1].HTMLURL != gl.URL+"/acme/backend/shop" {
		t.Fatalf("listed = %+v", listed)
	}
	code, body = f.send(http.MethodPut, f.users["member2"], strings.Replace(AppConnectedRepositoryPath, "{id}", f.app.String(), 1), map[string]any{"repository": "acme/backend/shop"})
	f.expect(t, "pick", code, body, http.StatusOK, "")
	tpl, err := sourcelinks.Load(f.ctx, f.pool, f.app, "abc123")
	if err != nil || tpl.Repository != gl.URL+"/acme/backend/shop" {
		t.Fatalf("links repository = %q, %v", tpl.Repository, err)
	}

	// Removing it removes the credentials.
	code, body = f.send(http.MethodDelete, admin, connPath, nil)
	f.expect(t, "remove", code, body, http.StatusNoContent, "")
	if n := f.count(t, `SELECT count(*) FROM gitlab_credentials`); n != 0 {
		t.Fatalf("%d credentials left after remove", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'repository_connection.created' AND metadata->>'kind' = 'gitlab'`); n != 1 {
		t.Fatalf("gitlab connect audit events = %d", n)
	}
	f.assertNoGitLabSecrets(t, gl)
}

// TestGitLabTokenRefresh: an access token past its two hours is refreshed
// transparently; a refresh GitLab refuses shows the connection as broken,
// while an outage leaves it as it was.
func TestGitLabTokenRefresh(t *testing.T) {
	f, gl := setupGitLab(t)
	admin := f.users["admin"]
	f.connectGitLab(t, gl, admin, "acme")
	org := uuid.MustParse(f.org.String())
	connPath := OrgsPath + "/acme/repository-connection"

	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatal(err)
	}
	if n := gl.Refreshes(); n != 0 {
		t.Fatalf("refreshes before expiry = %d", n)
	}
	f.clock.Advance(2 * time.Hour)
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatalf("after expiry: %v", err)
	}
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatal(err)
	}
	if n := gl.Refreshes(); n != 1 {
		t.Fatalf("refreshes after expiry = %d, want 1", n)
	}

	// A token GitLab refuses before its time is refreshed once too.
	gl.RevokeAccessTokens()
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatalf("after a refused token: %v", err)
	}
	if n := gl.Refreshes(); n != 2 {
		t.Fatalf("refreshes after a refused token = %d, want 2", n)
	}

	// GitLab being down while refreshing is not a broken connection.
	f.clock.Advance(2 * time.Hour)
	gl.RefuseRefresh(http.StatusServiceUnavailable)
	if _, err := f.svc.Repositories(f.ctx, org); err == nil || errors.Is(err, repoconn.ErrBroken) {
		t.Fatalf("repositories during an outage = %v, want a plain error", err)
	}
	if c, err := f.svc.Connection(f.ctx, org); err != nil || c.Status != "active" {
		t.Fatalf("connection during an outage = %+v, %v", c, err)
	}

	// A refresh GitLab refuses (the authorization was revoked) breaks it.
	gl.RefuseRefresh(http.StatusBadRequest)
	code, body := f.get(admin, connPath)
	f.expect(t, "get after refused refresh", code, body, http.StatusOK, "")
	st := jsonOf[RepositoryConnectionState](t, body)
	if st.Connection == nil || st.Connection.Status != "broken" || st.Connection.BrokenAt == nil {
		t.Fatalf("connection after refused refresh = %+v", st.Connection)
	}
	if _, err := f.svc.Repositories(f.ctx, org); !errors.Is(err, repoconn.ErrBroken) {
		t.Fatalf("repositories on a broken connection = %v, want ErrBroken", err)
	}
	listPath := strings.Replace(AppConnectedRepositoriesPath, "{id}", f.app.String(), 1)
	code, body = f.get(admin, listPath)
	f.expect(t, "app list on broken", code, body, http.StatusOK, "")
	if got := jsonOf[AppRepositoriesBody](t, body); got.Connection != "broken" {
		t.Fatalf("app list on broken = %+v", got)
	}

	// Connecting again mends it.
	gl.RefuseRefresh(0)
	if c := f.connectGitLab(t, gl, admin, "acme"); c.Status != "active" {
		t.Fatalf("reconnected = %+v", c)
	}
	if _, err := f.svc.Repositories(f.ctx, org); err != nil {
		t.Fatalf("after reconnect: %v", err)
	}
	f.assertNoGitLabSecrets(t, gl)
}
