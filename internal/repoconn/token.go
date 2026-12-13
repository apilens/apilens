package repoconn

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

type tokenKey struct {
	base string
	id   int64
}

type cachedToken struct {
	value   string
	expires time.Time
}

// tokenSlack is how long before expiry a cached token is replaced, so a
// request never starts with a token about to lapse.
const tokenSlack = time.Minute

func keyOf(c Connection) tokenKey { return tokenKey{base: c.BaseURL, id: c.InstallationID} }

func (s *Service) forget(c Connection) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.tokens, keyOf(c))
}

// installationToken returns a token for the connection's installation. A
// cached one is reused until a minute before it expires (installation
// tokens last one hour); fresh forces a new one. GitHub refusing to mint
// one means the installation is gone: the connection turns broken.
func (s *Service) installationToken(ctx context.Context, c Connection, fresh bool) (string, error) {
	if !fresh {
		s.mu.Lock()
		t, ok := s.tokens[keyOf(c)]
		s.mu.Unlock()
		if ok && s.now().Add(tokenSlack).Before(t.expires) {
			return t.value, nil
		}
	}
	jwtToken, _, err := s.appJWT(ctx)
	if err != nil {
		return "", err
	}
	var out struct {
		Token     string    `json:"token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	res, err := s.call(ctx, http.MethodPost, APIBase(c.BaseURL)+"/app/installations/"+strconv.FormatInt(c.InstallationID, 10)+"/access_tokens", jwtToken, nil, &out)
	if err != nil {
		return "", err
	}
	switch {
	case res.Status == http.StatusCreated && out.Token != "":
	case res.Status == http.StatusNotFound, res.Status == http.StatusUnauthorized, res.Status == http.StatusForbidden && !res.rateLimited():
		s.forget(c)
		if _, err := s.setStatus(ctx, c, StatusBroken); err != nil && !errors.Is(err, ErrNotConnected) {
			return "", err
		}
		return "", ErrBroken
	default:
		return "", res.err()
	}
	s.mu.Lock()
	s.tokens[keyOf(c)] = cachedToken{value: out.Token, expires: out.ExpiresAt}
	s.mu.Unlock()
	if c.Status != StatusActive {
		if _, err := s.setStatus(ctx, c, StatusActive); err != nil && !errors.Is(err, ErrNotConnected) {
			return "", err
		}
	}
	return out.Token, nil
}

// Fetch calls the API of the organization's connection and decodes a JSON
// answer into out (nil to ignore it). On GitLab, path is under /api/v4 and
// the OAuth token is refreshed as needed (gitlab.go). On GitHub, it calls as
// the organization's installation and decodes a
// JSON answer into out (nil to ignore it). path is the API path with its
// query, such as "/repos/acme/shop/compare/a...b"; "/graphql" reaches the
// GraphQL API. An installation token GitHub refuses is replaced once,
// transparently. Statuses other than 2xx come back as *UpstreamError
// (ErrRateLimited for a rate limit); a revoked installation is ErrBroken.
// The response headers are returned for paging.
func (s *Service) Fetch(ctx context.Context, org uuid.UUID, method, path string, body, out any) (http.Header, error) {
	c, err := s.Connection(ctx, org)
	if err != nil {
		return nil, err
	}
	return s.hostOf(c).fetch(ctx, c, method, path, body, out)
}

func (h gitHubHost) fetch(ctx context.Context, c Connection, method, path string, body, out any) (http.Header, error) {
	s := h.s
	target := APIBase(c.BaseURL) + path
	if path == "/graphql" {
		target = graphQLURL(c.BaseURL)
	}
	for attempt := 0; ; attempt++ {
		tok, err := s.installationToken(ctx, c, attempt > 0)
		if err != nil {
			return nil, err
		}
		res, err := s.call(ctx, method, target, tok, body, out)
		if err != nil {
			return nil, err
		}
		switch {
		case res.Status >= 200 && res.Status < 300:
			return res.Header, nil
		case res.Status == http.StatusUnauthorized && attempt == 0:
			continue
		case res.Status == http.StatusUnauthorized:
			s.forget(c)
			return nil, ErrBroken
		}
		return res.Header, res.err()
	}
}

// Repository is a repository the installation can read.
type Repository struct {
	ID            int64  `json:"id"`
	FullName      string `json:"full_name"`
	HTMLURL       string `json:"html_url"`
	Private       bool   `json:"private"`
	DefaultBranch string `json:"default_branch"`
}

// maxRepositoryPages bounds listing an installation's repositories (100 a
// page).
const maxRepositoryPages = 20

// Repositories lists the repositories the organization's connection grants,
// ordered by name: the installation's on GitHub, the projects the
// authorizing user can read on GitLab ("group/sub/project").
func (s *Service) Repositories(ctx context.Context, org uuid.UUID) ([]Repository, error) {
	c, err := s.Connection(ctx, org)
	if err != nil {
		return nil, err
	}
	return s.hostOf(c).repositories(ctx, c)
}

func (h gitHubHost) repositories(ctx context.Context, c Connection) ([]Repository, error) {
	all := []Repository{}
	for page := 1; page <= maxRepositoryPages; page++ {
		var out struct {
			Repositories []Repository `json:"repositories"`
		}
		hdr, err := h.fetch(ctx, c, http.MethodGet, "/installation/repositories?per_page=100&page="+strconv.Itoa(page), nil, &out)
		if err != nil {
			return nil, fmt.Errorf("list repositories: %w", err)
		}
		all = append(all, out.Repositories...)
		if !strings.Contains(hdr.Get("Link"), `rel="next"`) {
			break
		}
	}
	slices.SortFunc(all, func(a, b Repository) int { return strings.Compare(a.FullName, b.FullName) })
	return all, nil
}
