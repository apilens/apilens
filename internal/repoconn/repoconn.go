// Package repoconn is an organization's Repository connection: authorized
// access to its GitHub repositories, used to read commits and blame
// (Incidents v2, slice B). The install creates its own GitHub App through
// GitHub's manifest flow, an organization admin installs it on selected
// repositories, and installation tokens are fetched on demand.
//
// Nothing here authorizes a caller: the API layer checks instance admin,
// organization admin and project admin first.
package repoconn

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/identity/keys"
)

// Kind is the host kind of a Repository connection.
type Kind string

// The kinds of connection.
const (
	// KindGitHub: GitHub or GitHub Enterprise Server, through the install's
	// GitHub App.
	KindGitHub Kind = "github"
	// KindGitLab: GitLab.com or a self-managed GitLab, through an OAuth
	// application the organization registers (gitlab.go).
	KindGitLab Kind = "gitlab"
)

// host is what differs between GitHub and GitLab once a connection exists.
type host interface {
	// check asks the host whether it still honours the connection and
	// records the answer.
	check(ctx context.Context, c Connection) (Connection, error)
	// fetch calls the host's API as the connection (see Fetch).
	fetch(ctx context.Context, c Connection, method, path string, body, out any) (http.Header, error)
	// repositories lists what the connection grants (see Repositories).
	repositories(ctx context.Context, c Connection) ([]Repository, error)
}

// hostOf is the one place a connection's kind picks its host.
func (s *Service) hostOf(c Connection) host {
	if c.Kind == KindGitLab {
		return gitLabHost{s}
	}
	return gitHubHost{s}
}

// Connection statuses.
const (
	StatusActive = "active"
	// StatusBroken: GitHub no longer honours the installation (uninstalled,
	// suspended, or the App deleted).
	StatusBroken = "broken"
)

// Errors returned by Service.
var (
	// ErrUnavailable: the identity key-encryption key is not configured in
	// this process, so secrets cannot be sealed or opened.
	ErrUnavailable = errors.New("repoconn: secrets unavailable")
	// ErrInvalid: a base URL, code or installation id is unusable.
	ErrInvalid = errors.New("repoconn: invalid input")
	// ErrNoApp: the install has not created its GitHub App.
	ErrNoApp = errors.New("repoconn: github app not created")
	// ErrAppExists: the install already has a GitHub App.
	ErrAppExists = errors.New("repoconn: github app already created")
	// ErrBadState: a state value is not one this install issued for this
	// caller, or it expired.
	ErrBadState = errors.New("repoconn: invalid or expired state")
	// ErrInstallationNotFound: GitHub knows no such installation of the App,
	// or the connecting admin's GitHub user cannot access it.
	ErrInstallationNotFound = errors.New("repoconn: installation not found")
	// ErrInstallationTaken: another organization already connected the
	// installation.
	ErrInstallationTaken = errors.New("repoconn: installation connected to another organization")
	// ErrNotConnected: the organization has no Repository connection.
	ErrNotConnected = errors.New("repoconn: not connected")
	// ErrBroken: GitHub no longer honours the organization's installation,
	// or GitLab refused to refresh its token.
	ErrBroken = errors.New("repoconn: connection broken")
	// ErrUnknownApp: no active app has the id.
	ErrUnknownApp = errors.New("repoconn: unknown app")
	// ErrRepositoryNotConnected: the repository is not among the
	// installation's repositories.
	ErrRepositoryNotConnected = errors.New("repoconn: repository not in the connection")
	// ErrRateLimited: GitHub or GitLab answered with a rate limit.
	ErrRateLimited = errors.New("repoconn: github rate limit")
)

// UpstreamError is a response of GitHub or GitLab the caller did not expect.
type UpstreamError struct {
	Status  int
	Message string
}

func (e *UpstreamError) Error() string {
	return fmt.Sprintf("repoconn: repository host answered %d: %s", e.Status, e.Message)
}

// Auditor records audit events; *audit.Recorder satisfies it.
type Auditor interface {
	Record(ctx context.Context, e audit.Event) error
}

// Service manages the install's GitHub App and the organizations'
// connections to it.
type Service struct {
	pool   *pgxpool.Pool
	sealer *keys.Sealer
	audit  Auditor
	client *http.Client
	logger *slog.Logger
	now    func() time.Time

	mu     sync.Mutex
	tokens map[tokenKey]cachedToken
}

// Options tune a Service; the zero value is for production.
type Options struct {
	// HTTPClient calls GitHub; nil is a client with a 15 second timeout.
	HTTPClient *http.Client
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// New returns a Service over pool. sealer (the identity key-encryption key)
// seals the App's private key and webhook secret; nil makes every operation
// that needs them fail with ErrUnavailable.
func New(pool *pgxpool.Pool, sealer *keys.Sealer, auditor Auditor, logger *slog.Logger, opts Options) *Service {
	s := &Service{pool: pool, sealer: sealer, audit: auditor, client: opts.HTTPClient, logger: logger, now: opts.Now, tokens: map[tokenKey]cachedToken{}}
	if s.client == nil {
		s.client = &http.Client{Timeout: 15 * time.Second}
	}
	if s.now == nil {
		s.now = time.Now
	}
	return s
}

// NormalizeBaseURL checks the web address of a GitHub host and returns it
// without a trailing slash: https://github.com or an Enterprise Server's
// origin. Plain http is accepted for a loopback host only (development and
// tests).
func NormalizeBaseURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" || len(raw) > 2048 {
		return "", ErrInvalid
	}
	if p := strings.Trim(u.Path, "/"); p != "" {
		return "", ErrInvalid
	}
	switch u.Scheme {
	case "https":
	case "http":
		if h := u.Hostname(); h != "localhost" && h != "127.0.0.1" && h != "::1" {
			return "", ErrInvalid
		}
	default:
		return "", ErrInvalid
	}
	return u.Scheme + "://" + strings.ToLower(u.Host), nil
}

// APIBase is the REST API root of the host at web base URL base:
// api.github.com for github.com, else the Enterprise Server's /api/v3.
func APIBase(base string) string {
	if base == "https://github.com" {
		return "https://api.github.com"
	}
	return base + "/api/v3"
}

func graphQLURL(base string) string {
	if base == "https://github.com" {
		return "https://api.github.com/graphql"
	}
	return base + "/api/graphql"
}

// GitHubApp is the install's own GitHub App, without its secrets.
type GitHubApp struct {
	BaseURL   string
	AppID     int64
	Slug      string
	HTMLURL   string
	CreatedAt time.Time
}

type appRow struct {
	GitHubApp
	privateKeyEnc   []byte
	clientID        string
	clientSecretEnc []byte
}

// App returns the install's GitHub App, or nil when it has not been created.
func (s *Service) App(ctx context.Context) (*GitHubApp, error) {
	r, err := s.appRow(ctx)
	if errors.Is(err, ErrNoApp) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r.GitHubApp, nil
}

func (s *Service) appRow(ctx context.Context) (appRow, error) {
	var r appRow
	err := s.pool.QueryRow(ctx, `SELECT base_url, app_id, slug, html_url, created_at, private_key_enc, client_id, client_secret_enc FROM github_apps`).
		Scan(&r.BaseURL, &r.AppID, &r.Slug, &r.HTMLURL, &r.CreatedAt, &r.privateKeyEnc, &r.clientID, &r.clientSecretEnc)
	if errors.Is(err, pgx.ErrNoRows) {
		return appRow{}, ErrNoApp
	}
	if err != nil {
		return appRow{}, fmt.Errorf("repoconn: get github app: %w", err)
	}
	return r, nil
}

const (
	aadPrivateKey    = "github_app:private_key"
	aadWebhookSecret = "github_app:webhook_secret"
	aadClientSecret  = "github_app:client_secret"
	stateLifetime    = time.Hour
)

// state is what an opaque state value carries between the console, GitHub
// and back. It is sealed, so only this install can issue or read one.
type state struct {
	Kind string    `json:"k"`
	User uuid.UUID `json:"u"`
	Org  uuid.UUID `json:"o,omitzero"`
	Base string    `json:"b,omitempty"`
	Exp  int64     `json:"e"`
}

func (s *Service) sealState(st state) (string, error) {
	if s.sealer == nil {
		return "", ErrUnavailable
	}
	st.Exp = s.now().Add(stateLifetime).Unix()
	raw, err := json.Marshal(st)
	if err != nil {
		return "", fmt.Errorf("repoconn: encode state: %w", err)
	}
	sealed, err := s.sealer.Seal(raw, []byte("repoconn:state"))
	if err != nil {
		return "", fmt.Errorf("repoconn: seal state: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (s *Service) openState(value, kind string, user uuid.UUID) (state, error) {
	if s.sealer == nil {
		return state{}, ErrUnavailable
	}
	sealed, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return state{}, ErrBadState
	}
	raw, err := s.sealer.Open(sealed, []byte("repoconn:state"))
	if err != nil {
		return state{}, ErrBadState
	}
	var st state
	if json.Unmarshal(raw, &st) != nil || st.Kind != kind || st.User != user || s.now().Unix() > st.Exp {
		return state{}, ErrBadState
	}
	return st, nil
}

// parseKey reads the App's private key (PKCS#1 or PKCS#8 PEM).
func parseKey(pem []byte) (*rsa.PrivateKey, error) {
	return jwt.ParseRSAPrivateKeyFromPEM(pem)
}

// appJWT signs the short-lived JWT an App authenticates as, valid for
// GitHub's ten minute maximum less a minute of clock drift on either side.
func (s *Service) appJWT(ctx context.Context) (token string, app GitHubApp, err error) {
	if s.sealer == nil {
		return "", GitHubApp{}, ErrUnavailable
	}
	r, err := s.appRow(ctx)
	if err != nil {
		return "", GitHubApp{}, err
	}
	pem, err := s.sealer.Open(r.privateKeyEnc, []byte(aadPrivateKey))
	if err != nil {
		return "", GitHubApp{}, fmt.Errorf("repoconn: open private key: %w", err)
	}
	key, err := parseKey(pem)
	if err != nil {
		return "", GitHubApp{}, fmt.Errorf("repoconn: parse private key: %w", err)
	}
	now := s.now()
	signed, err := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.RegisteredClaims{
		Issuer:    fmt.Sprint(r.AppID),
		IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
		ExpiresAt: jwt.NewNumericDate(now.Add(8 * time.Minute)),
	}).SignedString(key)
	if err != nil {
		return "", GitHubApp{}, fmt.Errorf("repoconn: sign app jwt: %w", err)
	}
	return signed, r.GitHubApp, nil
}
