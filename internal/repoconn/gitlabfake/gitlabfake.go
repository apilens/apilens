// Package gitlabfake is a fake GitLab (GitLab.com or self-managed) HTTP
// server for tests, built on httptest. It speaks the parts of the OAuth and
// REST APIs the Repository connection uses: the OAuth authorization code and
// refresh token grants (refresh tokens are single use, as on GitLab), the
// current user, the user's projects, and the repository routes compare,
// commit diff, file blame and file metadata over the history tests add with
// AddCommits. It checks what a real GitLab checks: the OAuth application's
// id, secret and redirect URI, and that an access token is alive. Tests run
// against its URL as the connection's base URL, so there is no mocked client
// interface.
package gitlabfake

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Project is a project the authorizing user can read.
type Project struct {
	ID            int64
	Path          string // path_with_namespace: "group/sub/project"
	Private       bool
	DefaultBranch string
}

// Request is one request the server served.
type Request struct {
	Method string
	Path   string
	Query  string
}

type tokenSet struct {
	refresh string
	expires time.Time
}

// Server is a fake GitLab. Its URL is the web base URL; the REST API is
// served under /api/v4.
type Server struct {
	*httptest.Server

	// ClientID and ClientSecret are the OAuth application's credentials the
	// server accepts; RedirectURI is the one it was registered with ("" accepts
	// any).
	ClientID     string
	ClientSecret string
	RedirectURI  string
	// Username is the login of the user who authorizes.
	Username string
	// Now is the clock tokens expire by; nil is time.Now.
	Now func() time.Time
	// TokenTTL is how long an access token lasts (two hours as on GitLab).
	TokenTTL time.Duration
	// PageSize is how many projects one page of the user's list holds.
	PageSize int

	mu        sync.Mutex
	codes     map[string]bool
	access    map[string]*tokenSet // access token -> its set
	refresh   map[string]bool      // live refresh tokens
	projects  []Project
	repos     map[string]*repoData
	requests  []Request
	refreshes int
	refusing  int // status the token endpoint answers refresh grants with; 0 none
	failures  []*failure
}

// New starts a fake GitLab that is closed with the test.
func New(t testing.TB) *Server {
	t.Helper()
	s := &Server{
		ClientID:     "app-" + randHex(6),
		ClientSecret: "gloas-" + randHex(12),
		Username:     "acme-admin",
		TokenTTL:     2 * time.Hour,
		PageSize:     100,
		codes:        map[string]bool{},
		access:       map[string]*tokenSet{},
		refresh:      map[string]bool{},
		repos:        map[string]*repoData{},
	}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.Close)
	return s
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *Server) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

// AuthorizationCode is a code GitLab would redirect the authorizing admin
// back with; the token endpoint accepts it once.
func (s *Server) AuthorizationCode() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	code := "code-" + randHex(8)
	s.codes[code] = true
	return code
}

// AddProject makes project readable by the authorizing user.
func (s *Server) AddProject(p Project) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.ID == 0 {
		p.ID = int64(1000 + len(s.projects))
	}
	if p.DefaultBranch == "" {
		p.DefaultBranch = "main"
	}
	s.projects = append(s.projects, p)
}

// RefuseRefresh makes the token endpoint answer every refresh grant with
// status (400 invalid_grant as for a revoked authorization, 503 for an
// outage); 0 serves them again.
func (s *Server) RefuseRefresh(status int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refusing = status
}

// RevokeAccessTokens makes GitLab refuse every access token minted so far
// with 401, as when the user revokes the application.
func (s *Server) RevokeAccessTokens() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.access {
		t.expires = time.Time{}
	}
}

// Refreshes is how many refresh grants succeeded.
func (s *Server) Refreshes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.refreshes
}

// Requests are the requests served so far, oldest first.
func (s *Server) Requests() []Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Request(nil), s.requests...)
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	s.requests = append(s.requests, Request{Method: r.Method, Path: r.URL.EscapedPath(), Query: r.URL.RawQuery})
	s.mu.Unlock()
	escaped := r.URL.EscapedPath()
	if strings.HasPrefix(escaped, "/api/v4/projects/") && s.injected(w, escaped) {
		return
	}
	switch {
	case r.Method == http.MethodPost && escaped == "/oauth/token":
		s.token(w, r)
	case escaped == "/api/v4/user" && r.Method == http.MethodGet:
		if s.authenticated(w, r) {
			reply(w, http.StatusOK, map[string]any{"id": 77, "username": s.Username, "name": "Acme Admin"})
		}
	case escaped == "/api/v4/projects" && r.Method == http.MethodGet:
		s.listProjects(w, r)
	case strings.HasPrefix(escaped, "/api/v4/projects/"):
		s.repoAPI(w, r, strings.TrimPrefix(escaped, "/api/v4/projects/"))
	default:
		message(w, http.StatusNotFound, "404 Not Found")
	}
}

func message(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"message": msg})
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func oauthError(w http.ResponseWriter, status int, code, description string) {
	reply(w, status, map[string]string{"error": code, "error_description": description})
}

// token serves POST /oauth/token for the authorization code and refresh token
// grants, as parameters of a form or a JSON body.
func (s *Server) token(w http.ResponseWriter, r *http.Request) {
	p := map[string]string{}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		_ = json.NewDecoder(r.Body).Decode(&p)
	} else {
		_ = r.ParseForm()
		for k := range r.PostForm {
			p[k] = r.PostForm.Get(k)
		}
	}
	if p["client_id"] != s.ClientID || p["client_secret"] != s.ClientSecret {
		oauthError(w, http.StatusUnauthorized, "invalid_client", "Client authentication failed due to unknown client, no client authentication included, or unsupported authentication method.")
		return
	}
	if s.RedirectURI != "" && p["redirect_uri"] != s.RedirectURI {
		oauthError(w, http.StatusBadRequest, "invalid_grant", "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch p["grant_type"] {
	case "authorization_code":
		if !s.codes[p["code"]] {
			oauthError(w, http.StatusBadRequest, "invalid_grant", "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.")
			return
		}
		delete(s.codes, p["code"])
	case "refresh_token":
		if s.refusing != 0 {
			oauthError(w, s.refusing, "invalid_grant", "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.")
			return
		}
		if !s.refresh[p["refresh_token"]] {
			oauthError(w, http.StatusBadRequest, "invalid_grant", "The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.")
			return
		}
		delete(s.refresh, p["refresh_token"])
		// Refreshing invalidates the access token issued with the refresh token.
		for _, t := range s.access {
			if t.refresh == p["refresh_token"] {
				t.expires = time.Time{}
			}
		}
		s.refreshes++
	default:
		oauthError(w, http.StatusBadRequest, "unsupported_grant_type", "The authorization grant type is not supported by the authorization server.")
		return
	}
	now := s.now()
	access, refresh := "glat-"+randHex(12), "glrt-"+randHex(12)
	s.access[access] = &tokenSet{refresh: refresh, expires: now.Add(s.TokenTTL)}
	s.refresh[refresh] = true
	reply(w, http.StatusOK, map[string]any{
		"access_token": access, "token_type": "Bearer", "expires_in": int(s.TokenTTL.Seconds()),
		"refresh_token": refresh, "created_at": now.Unix(),
	})
}

// authenticated checks the bearer access token is alive.
func (s *Server) authenticated(w http.ResponseWriter, r *http.Request) bool {
	raw, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	s.mu.Lock()
	t := s.access[raw]
	alive := t != nil && s.now().Before(t.expires)
	s.mu.Unlock()
	if !alive {
		reply(w, http.StatusUnauthorized, map[string]string{"error": "invalid_token", "error_description": "Token is expired. You can either do re-authorization or token refresh."})
		return false
	}
	return true
}

func (s *Server) listProjects(w http.ResponseWriter, r *http.Request) {
	if !s.authenticated(w, r) {
		return
	}
	page, perPage := 1, s.PageSize
	if n, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && n > 0 {
		page = n
	}
	if n, err := strconv.Atoi(r.URL.Query().Get("per_page")); err == nil && n > 0 && n < perPage {
		perPage = n
	}
	s.mu.Lock()
	all := append([]Project(nil), s.projects...)
	s.mu.Unlock()
	start := min((page-1)*perPage, len(all))
	end := min(start+perPage, len(all))
	if end < len(all) {
		w.Header().Set("X-Next-Page", strconv.Itoa(page+1))
		w.Header().Set("Link", fmt.Sprintf(`<%s/api/v4/projects?per_page=%d&page=%d>; rel="next"`, s.URL, perPage, page+1))
	}
	out := make([]map[string]any, 0, end-start)
	for _, p := range all[start:end] {
		visibility := "public"
		if p.Private {
			visibility = "private"
		}
		out = append(out, map[string]any{
			"id": p.ID, "path_with_namespace": p.Path, "web_url": s.URL + "/" + p.Path,
			"visibility": visibility, "default_branch": p.DefaultBranch,
		})
	}
	reply(w, http.StatusOK, out)
}

// unescape reads one URL-encoded path segment.
func unescape(segment string) string {
	v, err := url.PathUnescape(segment)
	if err != nil {
		return segment
	}
	return v
}
