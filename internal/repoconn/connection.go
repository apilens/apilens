package repoconn

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/apilens/apilens/internal/identity/audit"
)

// Connection is an organization's Repository connection.
type Connection struct {
	OrgID          uuid.UUID
	Kind           Kind
	BaseURL        string
	InstallationID int64
	AccountLogin   string
	Status         string
	BrokenAt       *time.Time
	CreatedAt      time.Time
}

const connectionColumns = `org_id, kind, base_url, installation_id, account_login, status, broken_at, created_at`

func scanConnection(row pgx.Row) (Connection, error) {
	var c Connection
	err := row.Scan(&c.OrgID, &c.Kind, &c.BaseURL, &c.InstallationID, &c.AccountLogin, &c.Status, &c.BrokenAt, &c.CreatedAt)
	return c, err
}

// Connection returns the organization's Repository connection, or
// ErrNotConnected.
func (s *Service) Connection(ctx context.Context, org uuid.UUID) (Connection, error) {
	c, err := scanConnection(s.pool.QueryRow(ctx, `SELECT `+connectionColumns+` FROM repository_connections WHERE org_id = $1`, org))
	if errors.Is(err, pgx.ErrNoRows) {
		return Connection{}, ErrNotConnected
	}
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: get connection: %w", err)
	}
	return c, nil
}

// InstallURL is where an organization admin installs the App on selected
// repositories. orgSlug travels in the state, readable, so the console that
// GitHub sends the admin back to knows which organization it is for.
func (s *Service) InstallURL(ctx context.Context, user, org uuid.UUID, orgSlug string) (string, error) {
	app, err := s.appRow(ctx)
	if err != nil {
		return "", err
	}
	st, err := s.sealState(state{Kind: "install", User: user, Org: org})
	if err != nil {
		return "", err
	}
	return app.BaseURL + "/apps/" + app.Slug + "/installations/new?state=" + url.QueryEscape(orgSlug+"."+st), nil
}

// SplitInstallState separates the organization slug from the sealed part of
// a state value InstallURL issued.
func SplitInstallState(value string) (orgSlug, sealed string, ok bool) {
	return strings.Cut(value, ".")
}

// Connect makes installation id of the App the organization's Repository
// connection, after GitHub redirected admin user back with it and the code
// of the user authorization they granted while installing. The installation
// is confirmed with GitHub, as the App, and the code proves the admin's
// GitHub user can access it, so no organization claims another's.
func (s *Service) Connect(ctx context.Context, user, org uuid.UUID, installationID int64, code, stateValue string) (Connection, error) {
	jwtToken, app, err := s.appJWT(ctx)
	if err != nil {
		return Connection{}, err
	}
	_, sealed, ok := SplitInstallState(stateValue)
	if !ok {
		return Connection{}, ErrBadState
	}
	st, err := s.openState(sealed, "install", user)
	if err != nil {
		return Connection{}, err
	}
	if st.Org != org {
		return Connection{}, ErrBadState
	}
	if installationID <= 0 {
		return Connection{}, ErrInvalid
	}
	var in struct {
		AppID   int64 `json:"app_id"`
		Account struct {
			Login string `json:"login"`
		} `json:"account"`
	}
	res, err := s.call(ctx, http.MethodGet, APIBase(app.BaseURL)+"/app/installations/"+strconv.FormatInt(installationID, 10), jwtToken, nil, &in)
	switch {
	case err != nil:
		return Connection{}, err
	case res.Status == http.StatusNotFound:
		return Connection{}, ErrInstallationNotFound
	case res.Status != http.StatusOK:
		return Connection{}, res.err()
	case in.AppID != app.AppID:
		return Connection{}, ErrInstallationNotFound
	}
	if err := s.proveAccess(ctx, installationID, code); err != nil {
		return Connection{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	c, err := s.saveConnection(ctx, tx, user, org, newConnection{
		kind: KindGitHub, base: app.BaseURL, installationID: installationID, login: in.Account.Login,
		meta: map[string]any{"installation_id": installationID},
		keep: func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `DELETE FROM gitlab_credentials WHERE org_id = $1`, org); err != nil {
				return fmt.Errorf("repoconn: drop gitlab credentials: %w", err)
			}
			return nil
		},
	})
	if err != nil {
		return Connection{}, err
	}
	s.forget(c)
	return c, nil
}

// newConnection is a Repository connection to store: its host, and what its
// kind audits and keeps beside it.
type newConnection struct {
	kind           Kind
	base           string
	installationID int64
	login          string
	// meta is the audit metadata beside kind and base_url.
	meta map[string]any
	// keep writes, in the same transaction, what the kind keeps beside the
	// connection row.
	keep func(tx pgx.Tx) error
}

// saveConnection makes n the organization's Repository connection within
// tx, replacing any other and clearing the repositories its apps picked
// from another host, audits it as created by user and commits.
func (s *Service) saveConnection(ctx context.Context, tx pgx.Tx, user, org uuid.UUID, n newConnection) (Connection, error) {
	if err := clearOtherPicks(ctx, tx, org, n.kind, n.base); err != nil {
		return Connection{}, err
	}
	c, err := scanConnection(tx.QueryRow(ctx, `INSERT INTO repository_connections (org_id, kind, base_url, installation_id, account_login, created_by)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (org_id) DO UPDATE SET kind = EXCLUDED.kind, base_url = EXCLUDED.base_url,
			installation_id = EXCLUDED.installation_id, account_login = EXCLUDED.account_login,
			status = 'active', broken_at = NULL, created_by = EXCLUDED.created_by, created_at = now()
		RETURNING `+connectionColumns, org, n.kind, n.base, n.installationID, n.login, user))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return Connection{}, ErrInstallationTaken
	}
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: store connection: %w", err)
	}
	if err := n.keep(tx); err != nil {
		return Connection{}, err
	}
	meta := map[string]any{"kind": n.kind, "base_url": n.base}
	maps.Copy(meta, n.meta)
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User: &user, Actor: &user, Org: &org, Kind: audit.RepositoryConnectionCreated,
		Target: audit.Target{Type: "repository_connection", ID: org.String(), Label: n.login},
		Meta:   meta,
	}); err != nil {
		return Connection{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Connection{}, fmt.Errorf("repoconn: commit: %w", err)
	}
	return c, nil
}

// proveAccess exchanges the code of the admin's user authorization for a user
// access token and checks the installation is among those their GitHub user
// can access. The token is used for this alone and never kept.
func (s *Service) proveAccess(ctx context.Context, installationID int64, code string) error {
	if code == "" || len(code) > 256 {
		return ErrInvalid
	}
	r, err := s.appRow(ctx)
	if err != nil {
		return err
	}
	if r.clientID == "" || len(r.clientSecretEnc) == 0 {
		return ErrNoApp
	}
	secret, err := s.sealer.Open(r.clientSecretEnc, []byte(aadClientSecret))
	if err != nil {
		return fmt.Errorf("repoconn: open client secret: %w", err)
	}
	form := url.Values{"client_id": {r.clientID}, "client_secret": {string(secret)}, "code": {code}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.BaseURL+"/login/oauth/access_token", strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("repoconn: request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	var tok struct {
		AccessToken string `json:"access_token"`
		Error       string `json:"error"`
	}
	res, err := s.send(req, &tok)
	switch {
	case err != nil:
		return err
	case res.Status != http.StatusOK:
		return res.err()
	case tok.AccessToken == "":
		// GitHub answers 200 with an error for a code it does not know.
		return ErrInvalid
	}
	const perPage = 100
	for page := 1; page <= 100; page++ {
		var list struct {
			Installations []struct {
				ID int64 `json:"id"`
			} `json:"installations"`
		}
		res, err := s.call(ctx, http.MethodGet, fmt.Sprintf("%s/user/installations?per_page=%d&page=%d", APIBase(r.BaseURL), perPage, page), tok.AccessToken, nil, &list)
		if err != nil {
			return err
		}
		if res.Status != http.StatusOK {
			return res.err()
		}
		for _, in := range list.Installations {
			if in.ID == installationID {
				return nil
			}
		}
		if len(list.Installations) < perPage {
			break
		}
	}
	return ErrInstallationNotFound
}

// clearOtherPicks clears the repositories the organization's apps picked
// from a connection to another host than kind at base: they name
// repositories the new connection does not have.
func clearOtherPicks(ctx context.Context, tx pgx.Tx, org uuid.UUID, kind Kind, base string) error {
	if _, err := tx.Exec(ctx, `UPDATE apps SET connected_repository = NULL
		WHERE connected_repository IS NOT NULL AND project_id IN (SELECT id FROM projects WHERE org_id = $1)
			AND EXISTS (SELECT 1 FROM repository_connections WHERE org_id = $1 AND (kind <> $2 OR base_url <> $3))`, org, kind, base); err != nil {
		return fmt.Errorf("repoconn: clear picked repositories: %w", err)
	}
	return nil
}

// Disconnect removes the organization's Repository connection, with its
// GitLab credentials, and clears the repositories its apps picked from it.
// Nothing changes on the host: uninstalling the GitHub App or revoking the
// GitLab application there is the organization's to do.
func (s *Service) Disconnect(ctx context.Context, user, org uuid.UUID) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("repoconn: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	c, err := scanConnection(tx.QueryRow(ctx, `DELETE FROM repository_connections WHERE org_id = $1 RETURNING `+connectionColumns, org))
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotConnected
	}
	if err != nil {
		return fmt.Errorf("repoconn: delete connection: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE apps SET connected_repository = NULL
		WHERE connected_repository IS NOT NULL AND project_id IN (SELECT id FROM projects WHERE org_id = $1)`, org); err != nil {
		return fmt.Errorf("repoconn: clear picked repositories: %w", err)
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User: &user, Actor: &user, Org: &org, Kind: audit.RepositoryConnectionRemoved,
		Target: audit.Target{Type: "repository_connection", ID: org.String(), Label: c.AccountLogin},
		Meta:   map[string]any{"kind": c.Kind, "base_url": c.BaseURL, "installation_id": c.InstallationID},
	}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("repoconn: commit: %w", err)
	}
	s.forget(c)
	return nil
}

// Check asks GitLab for the authorizing user (gitlab.go), or GitHub whether
// the installation still stands, as the App, and
// records the answer: an uninstalled or suspended installation turns the
// connection broken, a working one turns it active again. A GitHub that
// cannot be reached leaves the status as it was.
func (s *Service) Check(ctx context.Context, org uuid.UUID) (Connection, error) {
	c, err := s.Connection(ctx, org)
	if err != nil {
		return Connection{}, err
	}
	return s.hostOf(c).check(ctx, c)
}

// gitHubHost is the host of a GitHub connection.
type gitHubHost struct{ s *Service }

func (h gitHubHost) check(ctx context.Context, c Connection) (Connection, error) {
	s := h.s
	jwtToken, _, err := s.appJWT(ctx)
	if err != nil {
		return c, err
	}
	res, err := s.call(ctx, http.MethodGet, APIBase(c.BaseURL)+"/app/installations/"+strconv.FormatInt(c.InstallationID, 10), jwtToken, nil, nil)
	if err != nil {
		return c, err
	}
	switch {
	case res.Status == http.StatusOK:
		return s.setStatus(ctx, c, StatusActive)
	case res.Status == http.StatusNotFound, res.Status == http.StatusUnauthorized, res.Status == http.StatusForbidden && !res.rateLimited():
		s.forget(c)
		return s.setStatus(ctx, c, StatusBroken)
	}
	return c, nil
}

func (s *Service) setStatus(ctx context.Context, c Connection, status string) (Connection, error) {
	if c.Status == status {
		return c, nil
	}
	broken := "NULL"
	if status == StatusBroken {
		broken = "now()"
	}
	out, err := scanConnection(s.pool.QueryRow(ctx, `UPDATE repository_connections SET status = $2, broken_at = `+broken+`
		WHERE org_id = $1 RETURNING `+connectionColumns, c.OrgID, status))
	if errors.Is(err, pgx.ErrNoRows) {
		return Connection{}, ErrNotConnected
	}
	if err != nil {
		return Connection{}, fmt.Errorf("repoconn: set status: %w", err)
	}
	return out, nil
}

// reply is GitHub's answer to one request.
type reply struct {
	Status  int
	Header  http.Header
	Message string
}

func (r reply) rateLimited() bool {
	return r.Status == http.StatusTooManyRequests || (r.Status == http.StatusForbidden &&
		(r.Header.Get("X-RateLimit-Remaining") == "0" || r.Header.Get("Retry-After") != ""))
}

// err is the error of an answer the caller did not expect.
func (r reply) err() error {
	if r.rateLimited() {
		return ErrRateLimited
	}
	return &UpstreamError{Status: r.Status, Message: r.Message}
}

// call sends one request to GitHub with a bearer credential and decodes a
// JSON answer into out when the status is 200 or 201. Other statuses are
// returned for the caller to judge. Errors never carry the credential.
func (s *Service) call(ctx context.Context, method, target, bearer string, body, out any) (reply, error) {
	return s.callAs(ctx, "application/vnd.github+json", method, target, bearer, body, out)
}

// callAs is call with the Accept header of the host.
func (s *Service) callAs(ctx context.Context, accept, method, target, bearer string, body, out any) (reply, error) {
	var rd io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return reply{}, fmt.Errorf("repoconn: encode request: %w", err)
		}
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, rd)
	if err != nil {
		return reply{}, fmt.Errorf("repoconn: request: %w", err)
	}
	req.Header.Set("Accept", accept)
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return s.send(req, out)
}

// send does req and decodes a JSON answer into out when the status is 200 or
// 201.
func (s *Service) send(req *http.Request, out any) (reply, error) {
	resp, err := s.client.Do(req)
	if err != nil {
		return reply{}, fmt.Errorf("repoconn: host unreachable: %w", scrub(err))
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return reply{}, fmt.Errorf("repoconn: read response: %w", err)
	}
	res := reply{Status: resp.StatusCode, Header: resp.Header}
	if out != nil && (resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusCreated) {
		if err := json.Unmarshal(raw, out); err != nil {
			return res, &UpstreamError{Status: resp.StatusCode, Message: "unreadable response"}
		}
	}
	if resp.StatusCode >= 400 {
		var m struct {
			Message string `json:"message"`
			Error   string `json:"error"`
		}
		_ = json.Unmarshal(raw, &m)
		res.Message = m.Message
		if res.Message == "" {
			res.Message = m.Error
		}
	}
	return res, nil
}

// scrub drops the request URL from a transport error, keeping errors short.
func scrub(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err
	}
	return err
}
