// Package githubfake is a fake GitHub (or GitHub Enterprise Server) HTTP
// server for tests, built on httptest. It speaks the parts of the REST API
// the Repository connection uses (manifest conversion, App installations,
// installation tokens, an installation's repositories, the user
// authorization an installing admin grants and the installations their
// GitHub user can access) and checks what a
// real GitHub checks: the App JWT's signature, issuer and lifetime, and
// that an installation token is alive. Repository routes (compare, commit,
// contents, GraphQL blame) serve the history tests add with AddCommits. Tests run against its URL as the
// connection's base URL, so there is no mocked client interface.
package githubfake

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Repo is a repository an installation can read.
type Repo struct {
	ID            int64
	FullName      string
	Private       bool
	DefaultBranch string
}

// Request is one request the server served.
type Request struct {
	Method string
	Path   string
}

type installation struct {
	id      int64
	login   string
	repos   []Repo
	revoked bool
}

type token struct {
	installation int64
	expires      time.Time
	rejected     bool
}

// Server is a fake GitHub. Its URL is the web base URL; the REST API is
// served under /api/v3 as on Enterprise Server.
type Server struct {
	*httptest.Server

	// AppID, Slug, PEM, WebhookSecret, ClientID and ClientSecret are what
	// manifest conversion returns. The key is generated when the server
	// starts.
	AppID         int64
	Slug          string
	PEM           string
	WebhookSecret string
	ClientID      string
	ClientSecret  string

	// Now is the clock tokens expire by; nil is time.Now.
	Now func() time.Time
	// TokenTTL is how long a minted token lasts (one hour as on GitHub).
	TokenTTL time.Duration
	// PageSize is how many repositories one page of an installation's list
	// holds.
	PageSize int

	key *rsa.PrivateKey

	mu            sync.Mutex
	codes         map[string]bool
	userCodes     map[string][]int64
	userTokens    map[string][]int64
	installations map[int64]*installation
	tokens        map[string]*token
	requests      []Request
	minted        int
	repos         map[string]*repoData
	failures      []*failure
}

// New starts a fake GitHub that is closed with the test.
func New(t testing.TB) *Server {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{
		AppID:         424242,
		Slug:          "apilens-test",
		WebhookSecret: "whsec-" + randHex(8),
		ClientID:      "Iv1." + randHex(8),
		ClientSecret:  "cs-" + randHex(10),
		TokenTTL:      time.Hour,
		PageSize:      100,
		key:           key,
		codes:         map[string]bool{},
		userCodes:     map[string][]int64{},
		userTokens:    map[string][]int64{},
		installations: map[int64]*installation{},
		tokens:        map[string]*token{},
		PEM: string(pem.EncodeToMemory(&pem.Block{
			Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key),
		})),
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

// ManifestCode is a temporary code GitHub would redirect to the manifest's
// redirect_url with; conversion accepts it once.
func (s *Server) ManifestCode() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	code := randHex(10)
	s.codes[code] = true
	return code
}

// UserCode is the code GitHub sends the App's callback URL with after a
// GitHub user who can access the installations ids authorized the App while
// installing it; the token endpoint accepts it once.
func (s *Server) UserCode(ids ...int64) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	code := randHex(10)
	s.userCodes[code] = ids
	return code
}

// Install adds an installation of the App on repos, owned by login.
func (s *Server) Install(id int64, login string, repos ...Repo) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range repos {
		if repos[i].ID == 0 {
			repos[i].ID = int64(1000 + i)
		}
		if repos[i].DefaultBranch == "" {
			repos[i].DefaultBranch = "main"
		}
	}
	s.installations[id] = &installation{id: id, login: login, repos: repos}
}

// Revoke uninstalls the App: the installation answers 404 and its tokens
// stop working.
func (s *Server) Revoke(id int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if in := s.installations[id]; in != nil {
		in.revoked = true
	}
}

// RejectTokens makes GitHub refuse every token minted so far with 401, as
// when GitHub expires a token earlier than its expires_at.
func (s *Server) RejectTokens() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.tokens {
		t.rejected = true
	}
}

// Minted is how many installation tokens were created.
func (s *Server) Minted() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.minted
}

// Requests are the requests served so far, oldest first.
func (s *Server) Requests() []Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Request(nil), s.requests...)
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	s.requests = append(s.requests, Request{Method: r.Method, Path: r.URL.Path})
	s.mu.Unlock()
	path := strings.TrimPrefix(r.URL.Path, "/api/v3")
	if strings.HasPrefix(path, "/repos/") || path == "/api/graphql" {
		if s.injected(w, path) {
			return
		}
	}
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/login/oauth/access_token":
		s.userToken(w, r)
	case r.Method == http.MethodGet && path == "/user/installations":
		s.userInstallations(w, r)
	case r.Method == http.MethodPost && path == "/api/graphql":
		s.graphql(w, r)
	case r.Method == http.MethodPost && strings.HasPrefix(path, "/app-manifests/") && strings.HasSuffix(path, "/conversions"):
		s.convert(w, strings.TrimSuffix(strings.TrimPrefix(path, "/app-manifests/"), "/conversions"))
	case r.Method == http.MethodGet && strings.HasPrefix(path, "/app/installations/"):
		s.getInstallation(w, r, strings.TrimPrefix(path, "/app/installations/"))
	case r.Method == http.MethodPost && strings.HasPrefix(path, "/app/installations/") && strings.HasSuffix(path, "/access_tokens"):
		s.mint(w, r, strings.TrimSuffix(strings.TrimPrefix(path, "/app/installations/"), "/access_tokens"))
	case r.Method == http.MethodGet && path == "/installation/repositories":
		s.repositories(w, r)
	default:
		if !s.repoAPI(w, r, path) {
			message(w, http.StatusNotFound, "Not Found")
		}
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

func (s *Server) convert(w http.ResponseWriter, code string) {
	s.mu.Lock()
	ok := s.codes[code]
	delete(s.codes, code)
	s.mu.Unlock()
	if !ok {
		message(w, http.StatusNotFound, "Not Found")
		return
	}
	reply(w, http.StatusCreated, map[string]any{
		"id": s.AppID, "slug": s.Slug, "name": "APILens " + s.Slug,
		"html_url": s.URL + "/apps/" + s.Slug, "client_id": s.ClientID,
		"client_secret": s.ClientSecret, "webhook_secret": s.WebhookSecret, "pem": s.PEM,
	})
}

// checkJWT verifies the App JWT as GitHub does: RS256 signed by the App's
// key, issued by the App, lasting at most ten minutes.
func (s *Server) checkJWT(w http.ResponseWriter, r *http.Request) bool {
	raw, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		message(w, http.StatusUnauthorized, "A JSON web token could not be decoded")
		return false
	}
	claims := jwt.RegisteredClaims{}
	_, err := jwt.ParseWithClaims(raw, &claims, func(*jwt.Token) (any, error) { return &s.key.PublicKey, nil },
		jwt.WithValidMethods([]string{"RS256"}), jwt.WithTimeFunc(s.now), jwt.WithIssuer(strconv.FormatInt(s.AppID, 10)),
		jwt.WithExpirationRequired(), jwt.WithIssuedAt())
	if err != nil || claims.ExpiresAt == nil || claims.IssuedAt == nil || claims.ExpiresAt.Sub(claims.IssuedAt.Time) > 11*time.Minute {
		message(w, http.StatusUnauthorized, "A JSON web token could not be decoded")
		return false
	}
	return true
}

func (s *Server) lookup(id string) *installation {
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if in := s.installations[n]; in != nil && !in.revoked {
		return in
	}
	return nil
}

func (s *Server) getInstallation(w http.ResponseWriter, r *http.Request, id string) {
	if !s.checkJWT(w, r) {
		return
	}
	in := s.lookup(id)
	if in == nil {
		message(w, http.StatusNotFound, "Not Found")
		return
	}
	reply(w, http.StatusOK, map[string]any{
		"id": in.id, "app_id": s.AppID, "account": map[string]any{"login": in.login},
		"repository_selection": "selected",
	})
}

func (s *Server) mint(w http.ResponseWriter, r *http.Request, id string) {
	if !s.checkJWT(w, r) {
		return
	}
	in := s.lookup(id)
	if in == nil {
		message(w, http.StatusNotFound, "Not Found")
		return
	}
	value := "ghs_" + randHex(16)
	expires := s.now().Add(s.TokenTTL)
	s.mu.Lock()
	s.tokens[value] = &token{installation: in.id, expires: expires}
	s.minted++
	s.mu.Unlock()
	reply(w, http.StatusCreated, map[string]any{
		"token": value, "expires_at": expires.UTC().Format(time.RFC3339),
		"permissions": map[string]string{"contents": "read", "metadata": "read"},
	})
}

// installationFor authenticates an installation token.
func (s *Server) installationFor(w http.ResponseWriter, r *http.Request) *installation {
	raw, _ := strings.CutPrefix(r.Header.Get("Authorization"), "token ")
	if raw == r.Header.Get("Authorization") {
		raw, _ = strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	}
	s.mu.Lock()
	t := s.tokens[raw]
	var in *installation
	if t != nil {
		in = s.installations[t.installation]
	}
	alive := t != nil && !t.rejected && s.now().Before(t.expires) && in != nil && !in.revoked
	s.mu.Unlock()
	if !alive {
		message(w, http.StatusUnauthorized, "Bad credentials")
		return nil
	}
	return in
}

func (s *Server) repositories(w http.ResponseWriter, r *http.Request) {
	in := s.installationFor(w, r)
	if in == nil {
		return
	}
	page := 1
	if p, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && p > 0 {
		page = p
	}
	perPage := s.PageSize
	if n, err := strconv.Atoi(r.URL.Query().Get("per_page")); err == nil && n > 0 && n < perPage {
		perPage = n
	}
	start := min((page-1)*perPage, len(in.repos))
	end := min(start+perPage, len(in.repos))
	if end < len(in.repos) {
		w.Header().Set("Link", fmt.Sprintf(`<%s/api/v3/installation/repositories?per_page=%d&page=%d>; rel="next"`, s.URL, perPage, page+1))
	}
	out := make([]map[string]any, 0, end-start)
	for _, repo := range in.repos[start:end] {
		out = append(out, map[string]any{
			"id": repo.ID, "full_name": repo.FullName, "private": repo.Private,
			"html_url": s.URL + "/" + repo.FullName, "default_branch": repo.DefaultBranch,
		})
	}
	reply(w, http.StatusOK, map[string]any{"total_count": len(in.repos), "repositories": out})
}

// userToken exchanges a user authorization code for a user access token, as
// GitHub's web flow does: a bad code or client answers 200 with an error.
func (s *Server) userToken(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		message(w, http.StatusBadRequest, "Bad Request")
		return
	}
	s.mu.Lock()
	ids, ok := s.userCodes[r.Form.Get("code")]
	delete(s.userCodes, r.Form.Get("code"))
	s.mu.Unlock()
	if r.Form.Get("client_id") != s.ClientID || r.Form.Get("client_secret") != s.ClientSecret {
		reply(w, http.StatusOK, map[string]string{"error": "incorrect_client_credentials"})
		return
	}
	if !ok {
		reply(w, http.StatusOK, map[string]string{"error": "bad_verification_code"})
		return
	}
	value := "ghu_" + randHex(16)
	s.mu.Lock()
	s.userTokens[value] = ids
	s.mu.Unlock()
	reply(w, http.StatusOK, map[string]any{"access_token": value, "token_type": "bearer", "scope": ""})
}

// userInstallations lists the App's installations the user token's GitHub
// user can access, paged like GitHub.
func (s *Server) userInstallations(w http.ResponseWriter, r *http.Request) {
	raw, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	s.mu.Lock()
	ids, ok := s.userTokens[raw]
	var visible []*installation
	for _, id := range ids {
		if in := s.installations[id]; in != nil && !in.revoked {
			visible = append(visible, in)
		}
	}
	s.mu.Unlock()
	if !ok {
		message(w, http.StatusUnauthorized, "Bad credentials")
		return
	}
	page := 1
	if p, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && p > 0 {
		page = p
	}
	perPage := 30
	if n, err := strconv.Atoi(r.URL.Query().Get("per_page")); err == nil && n > 0 && n <= 100 {
		perPage = n
	}
	start := min((page-1)*perPage, len(visible))
	end := min(start+perPage, len(visible))
	out := make([]map[string]any, 0, end-start)
	for _, in := range visible[start:end] {
		out = append(out, map[string]any{"id": in.id, "app_id": s.AppID, "account": map[string]any{"login": in.login}})
	}
	reply(w, http.StatusOK, map[string]any{"total_count": len(visible), "installations": out})
}
