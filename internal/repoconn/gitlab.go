package repoconn

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/identity/audit"
)

// KindGitLab is the kind of a connection to GitLab.com or a self-managed
// GitLab, made through an OAuth application the organization registers.
const KindGitLab = "gitlab"

// GitLabScope is the only scope the OAuth application is asked for: read
// access to the API, which covers compare, commits, blame and files.
const GitLabScope = "read_api"

// GitLabCallbackPath is the console page GitLab redirects the admin back to.
const GitLabCallbackPath = "/gitlab/authorized"

// GitLabRedirectURI is the redirect URI the OAuth application is registered
// with, for the console at uiURL.
func GitLabRedirectURI(uiURL string) string {
	return strings.TrimRight(uiURL, "/") + GitLabCallbackPath
}

func gitLabAPI(base string) string { return base + "/api/v4" }

func aadGitLab(what string, org uuid.UUID) []byte {
	return []byte("gitlab:" + what + ":" + org.String())
}

const maxGitLabField = 512

// AuthorizeGitLab returns where an organization admin authorizes the
// organization's GitLab OAuth application (registered on the GitLab at
// baseURL with redirectURI). The application's id and secret travel to the
// callback sealed in the state, which carries orgSlug readable in front.
func (s *Service) AuthorizeGitLab(user, org uuid.UUID, orgSlug, baseURL, applicationID, secret, redirectURI string) (string, error) {
	base, err := NormalizeBaseURL(baseURL)
	if err != nil {
		return "", err
	}
	applicationID, secret = strings.TrimSpace(applicationID), strings.TrimSpace(secret)
	if applicationID == "" || secret == "" || len(applicationID) > maxGitLabField || len(secret) > maxGitLabField {
		return "", ErrInvalid
	}
	st, err := s.sealState(state{Kind: KindGitLab, User: user, Org: org, Base: base, App: applicationID, Secret: secret, Redirect: redirectURI})
	if err != nil {
		return "", err
	}
	q := url.Values{
		"client_id": {applicationID}, "redirect_uri": {redirectURI}, "response_type": {"code"},
		"state": {orgSlug + "." + st}, "scope": {GitLabScope},
	}
	return base + "/oauth/authorize?" + q.Encode(), nil
}

type gitLabTokens struct {
	Access    string `json:"access_token"`
	Refresh   string `json:"refresh_token"`
	ExpiresIn int64  `json:"expires_in"`
	CreatedAt int64  `json:"created_at"`
}

// expiry is when the tokens lapse, by GitLab's own created_at when it sent
// one.
func (t gitLabTokens) expiry(now time.Time) time.Time {
	from := now
	if t.CreatedAt > 0 {
		from = time.Unix(t.CreatedAt, 0)
	}
	return from.Add(time.Duration(t.ExpiresIn) * time.Second)
}

// oauthToken calls GitLab's token endpoint with a grant.
func (s *Service) oauthToken(ctx context.Context, base string, grant url.Values) (gitLabTokens, reply, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/oauth/token", strings.NewReader(grant.Encode()))
	if err != nil {
		return gitLabTokens{}, reply{}, fmt.Errorf("repoconn: request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	var out gitLabTokens
	res, err := s.send(req, &out)
	return out, res, err
}

// ConnectGitLab makes the GitLab application authorized by admin user the
// organization's Repository connection: the code GitLab redirected back with
// is exchanged for tokens, stored sealed with the application's secret.
func (s *Service) ConnectGitLab(ctx context.Context, user, org uuid.UUID, code, stateValue string) (Connection, error) {
	_, sealed, ok := SplitInstallState(stateValue)
	if !ok {
		return Connection{}, ErrBadState
	}
	st, err := s.openState(sealed, KindGitLab, user)
	if err != nil {
		return Connection{}, err
	}
	if st.Org != org {
		return Connection{}, ErrBadState
	}
	code = strings.TrimSpace(code)
	if code == "" {
		return Connection{}, ErrInvalid
	}
	tok, res, err := s.oauthToken(ctx, st.Base, url.Values{
		"client_id": {st.App}, "client_secret": {st.Secret}, "code": {code},
		"grant_type": {"authorization_code"}, "redirect_uri": {st.Redirect},
	})
	switch {
	case err != nil:
		return Connection{}, err
	case res.Status == http.StatusBadRequest, res.Status == http.StatusUnauthorized:
		// An unknown or used code, or an application id and secret GitLab
		// does not recognise.
		return Connection{}, ErrInvalid
	case res.Status != http.StatusOK || tok.Access == "" || tok.Refresh == "":
		return Connection{}, res.err()
	}
	var me struct {
		Username string `json:"username"`
	}
	if res, err = s.callAs(ctx, "application/json", http.MethodGet, gitLabAPI(st.Base)+"/user", tok.Access, nil, &me); err != nil {
		return Connection{}, err
	} else if res.Status != http.StatusOK {
		return Connection{}, res.err()
	}

	secretEnc, err := s.sealer.Seal([]byte(st.Secret), aadGitLab("client_secret", org))
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: seal secret: %w", err)
	}
	accessEnc, refreshEnc, err := s.sealTokens(org, tok)
	if err != nil {
		return Connection{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := clearOtherPicks(ctx, tx, org, KindGitLab, st.Base); err != nil {
		return Connection{}, err
	}
	c, err := scanConnection(tx.QueryRow(ctx, `INSERT INTO repository_connections (org_id, kind, base_url, installation_id, account_login, created_by)
		VALUES ($1, $2, $3, 0, $4, $5)
		ON CONFLICT (org_id) DO UPDATE SET kind = EXCLUDED.kind, base_url = EXCLUDED.base_url,
			installation_id = 0, account_login = EXCLUDED.account_login,
			status = 'active', broken_at = NULL, created_by = EXCLUDED.created_by, created_at = now()
		RETURNING `+connectionColumns, org, KindGitLab, st.Base, me.Username, user))
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: store connection: %w", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO gitlab_credentials (org_id, application_id, redirect_uri, client_secret_enc, access_token_enc, refresh_token_enc, expires_at, refreshed_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (org_id) DO UPDATE SET application_id = EXCLUDED.application_id, redirect_uri = EXCLUDED.redirect_uri,
			client_secret_enc = EXCLUDED.client_secret_enc, access_token_enc = EXCLUDED.access_token_enc,
			refresh_token_enc = EXCLUDED.refresh_token_enc, expires_at = EXCLUDED.expires_at, refreshed_at = EXCLUDED.refreshed_at`,
		org, st.App, st.Redirect, secretEnc, accessEnc, refreshEnc, tok.expiry(s.now()), s.now()); err != nil {
		return Connection{}, fmt.Errorf("repoconn: store credentials: %w", err)
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User: &user, Actor: &user, Org: &org, Kind: audit.RepositoryConnectionCreated,
		Target: audit.Target{Type: "repository_connection", ID: org.String(), Label: me.Username},
		Meta:   map[string]any{"kind": KindGitLab, "base_url": st.Base, "application_id": st.App},
	}); err != nil {
		return Connection{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Connection{}, fmt.Errorf("repoconn: commit: %w", err)
	}
	return c, nil
}

func (s *Service) sealTokens(org uuid.UUID, tok gitLabTokens) (access, refresh []byte, err error) {
	if access, err = s.sealer.Seal([]byte(tok.Access), aadGitLab("access_token", org)); err != nil {
		return nil, nil, fmt.Errorf("repoconn: seal token: %w", err)
	}
	if refresh, err = s.sealer.Seal([]byte(tok.Refresh), aadGitLab("refresh_token", org)); err != nil {
		return nil, nil, fmt.Errorf("repoconn: seal token: %w", err)
	}
	return access, refresh, nil
}

type gitLabCredentials struct {
	applicationID, redirectURI       string
	secretEnc, accessEnc, refreshEnc []byte
	expiresAt                        time.Time
}

func scanCredentials(row pgx.Row) (gitLabCredentials, error) {
	var g gitLabCredentials
	err := row.Scan(&g.applicationID, &g.redirectURI, &g.secretEnc, &g.accessEnc, &g.refreshEnc, &g.expiresAt)
	return g, err
}

const credentialColumns = `application_id, redirect_uri, client_secret_enc, access_token_enc, refresh_token_enc, expires_at`

// gitLabToken returns a live access token of the connection. stale is a
// token GitLab just refused ("" for none): it is replaced even if it has not
// expired. Refresh tokens are single use, so refreshing holds the row's lock
// and a token another process refreshed meanwhile is taken as is. GitLab
// refusing the refresh means the authorization is gone: the connection
// turns broken.
func (s *Service) gitLabToken(ctx context.Context, c Connection, stale string) (string, error) {
	if s.sealer == nil {
		return "", ErrUnavailable
	}
	usable := func(g gitLabCredentials) (string, bool, error) {
		raw, err := s.sealer.Open(g.accessEnc, aadGitLab("access_token", c.OrgID))
		if err != nil {
			return "", false, fmt.Errorf("repoconn: open token: %w", err)
		}
		tok := string(raw)
		return tok, tok != stale && s.now().Add(tokenSlack).Before(g.expiresAt), nil
	}
	g, err := scanCredentials(s.pool.QueryRow(ctx, `SELECT `+credentialColumns+` FROM gitlab_credentials WHERE org_id = $1`, c.OrgID))
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotConnected
	}
	if err != nil {
		return "", fmt.Errorf("repoconn: get credentials: %w", err)
	}
	if tok, ok, err := usable(g); err != nil || ok {
		return tok, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", fmt.Errorf("repoconn: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	g, err = scanCredentials(tx.QueryRow(ctx, `SELECT `+credentialColumns+` FROM gitlab_credentials WHERE org_id = $1 FOR UPDATE`, c.OrgID))
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotConnected
	}
	if err != nil {
		return "", fmt.Errorf("repoconn: lock credentials: %w", err)
	}
	if tok, ok, err := usable(g); err != nil || ok {
		return tok, err
	}
	secret, err := s.sealer.Open(g.secretEnc, aadGitLab("client_secret", c.OrgID))
	if err != nil {
		return "", fmt.Errorf("repoconn: open secret: %w", err)
	}
	refresh, err := s.sealer.Open(g.refreshEnc, aadGitLab("refresh_token", c.OrgID))
	if err != nil {
		return "", fmt.Errorf("repoconn: open token: %w", err)
	}
	tok, res, err := s.oauthToken(ctx, c.BaseURL, url.Values{
		"client_id": {g.applicationID}, "client_secret": {string(secret)}, "refresh_token": {string(refresh)},
		"grant_type": {"refresh_token"}, "redirect_uri": {g.redirectURI},
	})
	switch {
	case err != nil:
		return "", err
	case res.Status == http.StatusBadRequest, res.Status == http.StatusUnauthorized:
		_ = tx.Rollback(ctx)
		if _, err := s.setStatus(ctx, c, StatusBroken); err != nil && !errors.Is(err, ErrNotConnected) {
			return "", err
		}
		return "", ErrBroken
	case res.Status != http.StatusOK || tok.Access == "" || tok.Refresh == "":
		return "", res.err()
	}
	accessEnc, refreshEnc, err := s.sealTokens(c.OrgID, tok)
	if err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `UPDATE gitlab_credentials SET access_token_enc = $2, refresh_token_enc = $3, expires_at = $4, refreshed_at = $5 WHERE org_id = $1`,
		c.OrgID, accessEnc, refreshEnc, tok.expiry(s.now()), s.now()); err != nil {
		return "", fmt.Errorf("repoconn: store tokens: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return "", fmt.Errorf("repoconn: commit: %w", err)
	}
	if c.Status != StatusActive {
		if _, err := s.setStatus(ctx, c, StatusActive); err != nil && !errors.Is(err, ErrNotConnected) {
			return "", err
		}
	}
	return tok.Access, nil
}

// fetchGitLab is Fetch for a GitLab connection: path is under /api/v4. A
// token GitLab refuses is refreshed once.
func (s *Service) fetchGitLab(ctx context.Context, c Connection, method, path string, body, out any) (http.Header, error) {
	stale := ""
	for attempt := 0; ; attempt++ {
		tok, err := s.gitLabToken(ctx, c, stale)
		if err != nil {
			return nil, err
		}
		res, err := s.callAs(ctx, "application/json", method, gitLabAPI(c.BaseURL)+path, tok, body, out)
		if err != nil {
			return nil, err
		}
		switch {
		case res.Status >= 200 && res.Status < 300:
			return res.Header, nil
		case res.Status == http.StatusUnauthorized && attempt == 0:
			stale = tok
			continue
		case res.Status == http.StatusUnauthorized:
			return nil, ErrBroken
		}
		return res.Header, res.err()
	}
}

// gitLabRepositories lists the projects the authorizing user can read the
// repository of (Reporter or above), ordered by path.
func (s *Service) gitLabRepositories(ctx context.Context, org uuid.UUID) ([]Repository, error) {
	all := []Repository{}
	for page := 1; page <= maxRepositoryPages; page++ {
		var out []struct {
			ID            int64  `json:"id"`
			Path          string `json:"path_with_namespace"`
			WebURL        string `json:"web_url"`
			Visibility    string `json:"visibility"`
			DefaultBranch string `json:"default_branch"`
		}
		h, err := s.Fetch(ctx, org, http.MethodGet, "/projects?membership=true&min_access_level=20&archived=false&order_by=path&sort=asc&per_page=100&page="+strconv.Itoa(page), nil, &out)
		if err != nil {
			return nil, fmt.Errorf("list projects: %w", err)
		}
		for _, p := range out {
			all = append(all, Repository{ID: p.ID, FullName: p.Path, HTMLURL: p.WebURL, Private: p.Visibility != "public", DefaultBranch: p.DefaultBranch})
		}
		if h.Get("X-Next-Page") == "" && !strings.Contains(h.Get("Link"), `rel="next"`) {
			break
		}
	}
	slices.SortFunc(all, func(a, b Repository) int { return strings.Compare(a.FullName, b.FullName) })
	return all, nil
}

// checkGitLab asks GitLab for the authorizing user, refreshing the token if
// due, and records the answer.
func (s *Service) checkGitLab(ctx context.Context, c Connection) (Connection, error) {
	_, err := s.fetchGitLab(ctx, c, http.MethodGet, "/user", nil, nil)
	switch {
	case err == nil:
		return s.setStatus(ctx, c, StatusActive)
	case errors.Is(err, ErrBroken):
		return s.setStatus(ctx, c, StatusBroken)
	}
	return c, err
}
