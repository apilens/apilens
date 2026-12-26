// Package github is the optional GitHub connection of a project (ADR 0026):
// the server acts as a GitHub App its operator registered, a project admin
// installs it on the project's repository, and the server then reads two
// things with an installation token: the commits of a release CI did not
// send them for (compare), and the commit that last changed a stack frame's
// line (blame), for suspect commits.
//
// Nothing here is needed for releases or suspects to work: without a
// connection, commits come from CI and the suspect is found by file.
package github

import (
	"bytes"
	"context"
	"crypto"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/config"
)

// Provider is the repository_connections.provider of a GitHub connection.
const Provider = "github"

// Errors of the App.
var (
	// ErrNotFound is a GitHub 404: no such installation, repository, ref or
	// file, or one the installation cannot see.
	ErrNotFound = errors.New("github: not found")
	// ErrState is a connect state that is malformed, forged or expired.
	ErrState = errors.New("github: invalid state")
)

// StateTTL is how long a connect link stays valid.
const StateTTL = 30 * time.Minute

// maxResponse bounds a GitHub response body read into memory.
const maxResponse = 8 << 20

// App is the server's GitHub App.
type App struct {
	id           int64
	slug         string
	clientID     string
	clientSecret string
	key          *rsa.PrivateKey
	stateKey     []byte
	api, web     string
	graphql      string
	http         *http.Client
	now          func() time.Time

	mu     sync.Mutex
	tokens map[int64]token
}

type token struct {
	value   string
	expires time.Time
}

// New returns the App of cfg; nil, nil when the connection is off. client
// is the HTTP client (http.DefaultClient's transport with a timeout when
// nil).
func New(cfg config.GitHubAppConfig, client *http.Client) (*App, error) {
	if !cfg.Enabled() {
		return nil, nil
	}
	pemKey, err := cfg.Key()
	if err != nil {
		return nil, err
	}
	key, err := parseKey(pemKey)
	if err != nil {
		return nil, fmt.Errorf("github: private key: %w", err)
	}
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	api := strings.TrimRight(cfg.APIURL, "/")
	// The state key is derived from the private key, so it needs no setting
	// of its own and changes when the key is rotated.
	mac := sha256.Sum256(append([]byte("apilens github connect state\x00"), pemKey...))
	return &App{
		id: cfg.AppID, slug: cfg.Slug, clientID: cfg.ClientID, clientSecret: cfg.ClientSecret, key: key, stateKey: mac[:],
		api: api, web: strings.TrimRight(cfg.WebURL, "/"), graphql: graphqlURL(api), http: client, now: time.Now,
		tokens: map[int64]token{},
	}, nil
}

// graphqlURL is the GraphQL endpoint next to a REST root: api.github.com/graphql,
// or <host>/api/graphql next to <host>/api/v3 on Enterprise Server.
func graphqlURL(api string) string {
	if base, ok := strings.CutSuffix(api, "/api/v3"); ok {
		return base + "/api/graphql"
	}
	return api + "/graphql"
}

func parseKey(b []byte) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(b)
	if block == nil {
		return nil, errors.New("not PEM")
	}
	if k, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return k, nil
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	rk, ok := k.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("not an RSA key")
	}
	return rk, nil
}

// Slug is the App's URL name.
func (a *App) Slug() string { return a.slug }

// InstallURL is where a person installs the App, carrying state back to the
// callback.
func (a *App) InstallURL(state string) string {
	return a.web + "/apps/" + url.PathEscape(a.slug) + "/installations/new?" + url.Values{"state": {state}}.Encode()
}

// b64 is unpadded base64url, as JWTs use.
var b64 = base64.RawURLEncoding

// JWT is the App's own token (RS256, 9 minutes, issued a minute in the past
// for clock skew), which authenticates as the App to get installation tokens.
func (a *App) JWT() (string, error) {
	now := a.now()
	header := b64.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(map[string]any{"iat": now.Add(-time.Minute).Unix(), "exp": now.Add(9 * time.Minute).Unix(), "iss": strconv.FormatInt(a.id, 10)})
	if err != nil {
		return "", err
	}
	signing := header + "." + b64.EncodeToString(claims)
	sum := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, a.key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return signing + "." + b64.EncodeToString(sig), nil
}

// State is what a connect link carries through GitHub and back: the project
// being connected, the person connecting and when the link expires.
type State struct {
	Project uuid.UUID
	User    uuid.UUID
	Expires time.Time
}

type stateBody struct {
	P string `json:"p"`
	U string `json:"u"`
	E int64  `json:"e"`
	N string `json:"n"`
}

// SignState returns the signed state of a connect link for user connecting
// project, valid StateTTL.
func (a *App) SignState(project, user uuid.UUID) (string, error) {
	nonce := make([]byte, 8)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	body, err := json.Marshal(stateBody{P: project.String(), U: user.String(), E: a.now().Add(StateTTL).Unix(), N: b64.EncodeToString(nonce)})
	if err != nil {
		return "", err
	}
	payload := b64.EncodeToString(body)
	return payload + "." + b64.EncodeToString(a.mac(payload)), nil
}

// VerifyState checks a state SignState made and that it has not expired;
// ErrState otherwise.
func (a *App) VerifyState(s string) (State, error) {
	payload, sig, ok := strings.Cut(s, ".")
	if !ok {
		return State{}, ErrState
	}
	got, err := b64.DecodeString(sig)
	if err != nil || !hmac.Equal(got, a.mac(payload)) {
		return State{}, ErrState
	}
	raw, err := b64.DecodeString(payload)
	if err != nil {
		return State{}, ErrState
	}
	var b stateBody
	if err := json.Unmarshal(raw, &b); err != nil {
		return State{}, ErrState
	}
	project, err1 := uuid.Parse(b.P)
	user, err2 := uuid.Parse(b.U)
	exp := time.Unix(b.E, 0)
	if err1 != nil || err2 != nil || !a.now().Before(exp) {
		return State{}, ErrState
	}
	return State{Project: project, User: user, Expires: exp}, nil
}

func (a *App) mac(payload string) []byte {
	m := hmac.New(sha256.New, a.stateKey)
	m.Write([]byte(payload))
	return m.Sum(nil)
}

// do sends a request with auth ("Bearer <token>") and decodes a 2xx JSON
// answer into out (when non-nil). A 404 is ErrNotFound.
func (a *App) do(ctx context.Context, method, target, auth string, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	if strings.Contains(target, "/login/oauth/") {
		// The OAuth endpoint answers a form unless asked for JSON.
		req.Header.Set("Accept", "application/json")
	}
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", "apilens")
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.http.Do(req)
	if err != nil {
		return fmt.Errorf("github: %s %s: %w", method, redact(target), err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse))
	if err != nil {
		return fmt.Errorf("github: %s %s: %w", method, redact(target), err)
	}
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return ErrNotFound
	case resp.StatusCode < 200 || resp.StatusCode > 299:
		var e struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &e)
		return fmt.Errorf("github: %s %s: %d %s", method, redact(target), resp.StatusCode, e.Message)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("github: %s %s: decode: %w", method, redact(target), err)
	}
	return nil
}

// redact drops the query of a URL for errors and logs.
func redact(target string) string {
	if i := strings.IndexByte(target, '?'); i >= 0 {
		return target[:i]
	}
	return target
}

// appAuth is the Authorization of a request made as the App.
func (a *App) appAuth() (string, error) {
	jwt, err := a.JWT()
	if err != nil {
		return "", err
	}
	return "Bearer " + jwt, nil
}

// InstallationToken returns a token of installation, cached until a minute
// before it expires.
func (a *App) InstallationToken(ctx context.Context, installation int64) (string, error) {
	a.mu.Lock()
	t, ok := a.tokens[installation]
	a.mu.Unlock()
	if ok && a.now().Before(t.expires.Add(-time.Minute)) {
		return t.value, nil
	}
	auth, err := a.appAuth()
	if err != nil {
		return "", err
	}
	var out struct {
		Token     string    `json:"token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	if err := a.do(ctx, http.MethodPost, fmt.Sprintf("%s/app/installations/%d/access_tokens", a.api, installation), auth, nil, &out); err != nil {
		return "", err
	}
	if out.Token == "" {
		return "", errors.New("github: installation token: empty token")
	}
	a.mu.Lock()
	a.tokens[installation] = token{value: out.Token, expires: out.ExpiresAt}
	a.mu.Unlock()
	return out.Token, nil
}

// Forget drops the cached token of installation (after a disconnect).
func (a *App) Forget(installation int64) {
	a.mu.Lock()
	delete(a.tokens, installation)
	a.mu.Unlock()
}

// Installation is an installation of the App.
type Installation struct {
	ID int64
	// Account is the user or organization login it is installed on.
	Account string
}

// GetInstallation reads an installation as the App.
func (a *App) GetInstallation(ctx context.Context, installation int64) (Installation, error) {
	auth, err := a.appAuth()
	if err != nil {
		return Installation{}, err
	}
	var out struct {
		ID      int64 `json:"id"`
		Account struct {
			Login string `json:"login"`
		} `json:"account"`
	}
	if err := a.do(ctx, http.MethodGet, fmt.Sprintf("%s/app/installations/%d", a.api, installation), auth, nil, &out); err != nil {
		return Installation{}, err
	}
	return Installation{ID: out.ID, Account: out.Account.Login}, nil
}

// Repository is a repository by owner and name.
type Repository struct {
	Owner string
	Name  string
}

// InstallationRepositories lists (the first page of) the repositories an
// installation can read.
func (a *App) InstallationRepositories(ctx context.Context, installation int64) ([]Repository, error) {
	tok, err := a.InstallationToken(ctx, installation)
	if err != nil {
		return nil, err
	}
	var out struct {
		Repositories []struct {
			Name  string `json:"name"`
			Owner struct {
				Login string `json:"login"`
			} `json:"owner"`
		} `json:"repositories"`
	}
	if err := a.do(ctx, http.MethodGet, a.api+"/installation/repositories?per_page=100", "Bearer "+tok, nil, &out); err != nil {
		return nil, err
	}
	repos := make([]Repository, 0, len(out.Repositories))
	for _, r := range out.Repositories {
		repos = append(repos, Repository{Owner: r.Owner.Login, Name: r.Name})
	}
	return repos, nil
}

// UserCanSeeInstallation exchanges the OAuth code GitHub hands the callback
// for a user token and reports whether that user can access installation:
// the check that the person connecting did install (or may use) it, so a
// forged callback cannot attach someone else's installation to a project.
func (a *App) UserCanSeeInstallation(ctx context.Context, code string, installation int64) (bool, error) {
	var tok struct {
		AccessToken string `json:"access_token"`
		Error       string `json:"error"`
	}
	form := map[string]string{"client_id": a.clientID, "client_secret": a.clientSecret, "code": code}
	if err := a.do(ctx, http.MethodPost, a.web+"/login/oauth/access_token", "", form, &tok); err != nil {
		return false, err
	}
	if tok.AccessToken == "" {
		return false, fmt.Errorf("github: oauth code: %s", tok.Error)
	}
	for page := 1; page <= 10; page++ {
		var out struct {
			Installations []struct {
				ID int64 `json:"id"`
			} `json:"installations"`
		}
		target := fmt.Sprintf("%s/user/installations?per_page=100&page=%d", a.api, page)
		if err := a.do(ctx, http.MethodGet, target, "Bearer "+tok.AccessToken, nil, &out); err != nil {
			return false, err
		}
		for _, i := range out.Installations {
			if i.ID == installation {
				return true, nil
			}
		}
		if len(out.Installations) < 100 {
			break
		}
	}
	return false, nil
}
