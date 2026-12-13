package repoconn

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/identity/audit"
)

// ManifestStart is what the console submits to GitHub to create the App: a
// form POST of Manifest to PostURL.
type ManifestStart struct {
	PostURL  string
	Manifest string
}

// Manifest is GitHub's App manifest. Webhooks are off: GitHub never needs to
// reach the install. The App reads repository contents and metadata only. The
// admin who installs it also authorizes it as their GitHub user, which proves
// they can access the installation; GitHub then sends them to the callback
// URL instead of a setup URL.
type manifest struct {
	Name                  string            `json:"name"`
	URL                   string            `json:"url"`
	HookAttributes        hookAttributes    `json:"hook_attributes"`
	RedirectURL           string            `json:"redirect_url"`
	CallbackURLs          []string          `json:"callback_urls"`
	RequestOAuthOnInstall bool              `json:"request_oauth_on_install"`
	Public                bool              `json:"public"`
	DefaultPermissions    map[string]string `json:"default_permissions"`
	DefaultEvents         []string          `json:"default_events"`
}

type hookAttributes struct {
	URL    string `json:"url"`
	Active bool   `json:"active"`
}

// StartManifest prepares creating the install's GitHub App on the host at
// baseURL on behalf of user. uiURL is the console's origin: GitHub sends the
// admin back to uiURL/settings/github-app and, after an installation, to
// uiURL/github/installed with the user authorization's code.
func (s *Service) StartManifest(ctx context.Context, user uuid.UUID, baseURL, uiURL string) (ManifestStart, error) {
	base, err := NormalizeBaseURL(baseURL)
	if err != nil {
		return ManifestStart{}, err
	}
	if _, err := s.appRow(ctx); err == nil {
		return ManifestStart{}, ErrAppExists
	} else if !errors.Is(err, ErrNoApp) {
		return ManifestStart{}, err
	}
	st, err := s.sealState(state{Kind: "manifest", User: user, Base: base})
	if err != nil {
		return ManifestStart{}, err
	}
	ui := strings.TrimRight(uiURL, "/")
	suffix := make([]byte, 3)
	_, _ = rand.Read(suffix)
	raw, err := json.Marshal(manifest{
		Name:                  "APILens " + hex.EncodeToString(suffix),
		URL:                   ui,
		HookAttributes:        hookAttributes{URL: ui + "/github/webhook-unused", Active: false},
		RedirectURL:           ui + "/settings/github-app",
		CallbackURLs:          []string{ui + "/github/installed"},
		RequestOAuthOnInstall: true,
		Public:                true,
		DefaultPermissions:    map[string]string{"contents": "read", "metadata": "read"},
		DefaultEvents:         []string{},
	})
	if err != nil {
		return ManifestStart{}, fmt.Errorf("repoconn: encode manifest: %w", err)
	}
	return ManifestStart{PostURL: base + "/settings/apps/new?state=" + url.QueryEscape(st), Manifest: string(raw)}, nil
}

type conversion struct {
	ID            int64  `json:"id"`
	Slug          string `json:"slug"`
	HTMLURL       string `json:"html_url"`
	PEM           string `json:"pem"`
	WebhookSecret string `json:"webhook_secret"`
	ClientID      string `json:"client_id"`
	ClientSecret  string `json:"client_secret"`
}

// CompleteManifest finishes creating the GitHub App: GitHub redirected the
// admin back with code and state, and the code is exchanged for the App's
// id, private key, webhook secret and OAuth client, the secrets stored sealed.
func (s *Service) CompleteManifest(ctx context.Context, user uuid.UUID, code, stateValue string) (GitHubApp, error) {
	st, err := s.openState(stateValue, "manifest", user)
	if err != nil {
		return GitHubApp{}, err
	}
	if code == "" || len(code) > 256 || strings.ContainsAny(code, "/?#% ") {
		return GitHubApp{}, ErrInvalid
	}
	if _, err := s.appRow(ctx); err == nil {
		return GitHubApp{}, ErrAppExists
	} else if !errors.Is(err, ErrNoApp) {
		return GitHubApp{}, err
	}
	var conv conversion
	res, err := s.call(ctx, http.MethodPost, APIBase(st.Base)+"/app-manifests/"+code+"/conversions", "", nil, &conv)
	if err != nil {
		return GitHubApp{}, err
	}
	if res.Status == http.StatusNotFound {
		return GitHubApp{}, ErrInvalid
	}
	if res.Status != http.StatusCreated {
		return GitHubApp{}, res.err()
	}
	if conv.ID == 0 || conv.Slug == "" || conv.WebhookSecret == "" || conv.ClientID == "" || conv.ClientSecret == "" {
		return GitHubApp{}, &UpstreamError{Status: res.Status, Message: "unreadable manifest conversion"}
	}
	if _, err := parseKey([]byte(conv.PEM)); err != nil {
		return GitHubApp{}, &UpstreamError{Status: res.Status, Message: "conversion carries no usable private key"}
	}
	keyEnc, err := s.sealer.Seal([]byte(conv.PEM), []byte(aadPrivateKey))
	if err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: seal private key: %w", err)
	}
	secretEnc, err := s.sealer.Seal([]byte(conv.WebhookSecret), []byte(aadWebhookSecret))
	if err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: seal webhook secret: %w", err)
	}
	clientSecretEnc, err := s.sealer.Seal([]byte(conv.ClientSecret), []byte(aadClientSecret))
	if err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: seal client secret: %w", err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	app := GitHubApp{BaseURL: st.Base, AppID: conv.ID, Slug: conv.Slug, HTMLURL: conv.HTMLURL}
	tag, err := tx.Exec(ctx, `INSERT INTO github_apps (base_url, app_id, slug, html_url, private_key_enc, webhook_secret_enc, client_id, client_secret_enc, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`, app.BaseURL, app.AppID, app.Slug, app.HTMLURL, keyEnc, secretEnc, conv.ClientID, clientSecretEnc, user)
	if err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: store github app: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return GitHubApp{}, ErrAppExists
	}
	if err := tx.QueryRow(ctx, `SELECT created_at FROM github_apps`).Scan(&app.CreatedAt); err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: read github app: %w", err)
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User: &user, Actor: &user, Kind: audit.GitHubAppCreated,
		Target: audit.Target{Type: "github_app", ID: fmt.Sprint(app.AppID), Label: app.Slug},
		Meta:   map[string]any{"base_url": app.BaseURL, "app_id": app.AppID, "slug": app.Slug},
	}); err != nil {
		return GitHubApp{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return GitHubApp{}, fmt.Errorf("repoconn: commit: %w", err)
	}
	return app, nil
}
