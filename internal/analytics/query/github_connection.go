package query

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/features/github"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// The GitHub connection of a project. A project admin starts it (POST
// .../repository-connection/start answers the App's install link with a
// signed state), installs the App on GitHub, and GitHub sends the browser to
// the callback with the installation id, the state and an OAuth code. The
// callback checks the state (project, person, expiry) and, with the code,
// that this person can see the installation, then stores the connection and
// sends the browser back to Project settings › Integrations.
//
// Connecting lets the server read the repository's code, so it is an access
// decision: it needs manage_access on the project (project and organization
// admins), like changing who can see the project.

// Paths of the connection operations.
const (
	RepositoryConnectionPath = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/repository-connection"
	GitHubCallbackPath       = server.APIPrefix + "/integrations/github/callback"
)

// RepositoryConnection is a project's GitHub connection.
type RepositoryConnection struct {
	Provider       string    `json:"provider" enum:"github" doc:"The repository host."`
	Owner          string    `json:"owner" doc:"The account the repository belongs to."`
	Repo           string    `json:"repo" doc:"The repository name."`
	InstallationID int64     `json:"installation_id" doc:"The GitHub App installation."`
	ConnectedAt    time.Time `json:"connected_at" doc:"When it was connected."`
	ConnectedBy    string    `json:"connected_by" doc:"Who connected it: the person's name or email; empty when they are gone."`
}

type repositoryConnectionOutput struct {
	Body struct {
		Configured bool                  `json:"configured" doc:"Whether this server has a GitHub App set up (integrations.github_app). Without one the connection cannot be made; suspect commits still come from the commits CI sends."`
		AppSlug    string                `json:"app_slug,omitempty" doc:"The App's URL name, when configured."`
		Connection *RepositoryConnection `json:"connection" required:"true" doc:"The project's connection; null when it has none."`
	}
}

type repositoryConnectionInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
}

type startConnectionOutput struct {
	Body struct {
		InstallURL string `json:"install_url" doc:"Open this in the browser to install the App; GitHub comes back to the callback. Valid 30 minutes."`
	}
}

type githubCallbackInput struct {
	InstallationID int64  `query:"installation_id" doc:"The installation GitHub made or updated."`
	SetupAction    string `query:"setup_action" doc:"install, update or request."`
	State          string `query:"state" maxLength:"1024" doc:"The state of the install link."`
	Code           string `query:"code" maxLength:"256" doc:"The OAuth code of the person who installed it."`
}

type githubCallbackOutput struct {
	Status       int
	Location     string `header:"Location" doc:"{public_ui_url}/project/<slug>/settings/integrations?github=connected, or ?github=<error> on failure."`
	CacheControl string `header:"Cache-Control"`
	Referrer     string `header:"Referrer-Policy"`
}

func registerGitHubConnection(api huma.API, s *Service, guard *authz.Guard) {
	session := []map[string][]string{{authn.SchemeSession: {}}}
	codes := []identity.ErrCode{identity.CodeForbidden, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-repository-connection", Method: http.MethodGet, Path: RepositoryConnectionPath, Summary: "A project's GitHub connection",
		Description: "Whether this server has a GitHub App set up, and the project's connection to it. Needs view on the project.",
		Tags:        []string{server.TagProjects}, Security: session, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectView)},
	}, codes...), s.getRepositoryConnection)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "start-repository-connection", Method: http.MethodPost, Path: RepositoryConnectionPath + "/start", Summary: "Start connecting GitHub",
		Description: "Answers the GitHub App's install link for this project, carrying a signed state valid 30 minutes. 409 when the server " +
			"has no GitHub App set up. Needs manage_access on the project (admins): the connection lets the server read the repository.",
		Tags: []string{server.TagProjects}, Security: session, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectManageAccess)},
	}, codes...), s.startRepositoryConnection)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "delete-repository-connection", Method: http.MethodDelete, Path: RepositoryConnectionPath, DefaultStatus: http.StatusNoContent,
		Summary: "Disconnect GitHub",
		Description: "Removes the project's GitHub connection; commits already read stay. The App stays installed on GitHub until removed there. " +
			"404 when the project has no connection. Needs manage_access on the project (admins).",
		Tags: []string{server.TagProjects}, Security: session, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectManageAccess)},
	}, codes...), s.deleteRepositoryConnection)
	huma.Register(api, huma.Operation{
		OperationID: "github-connection-callback", Method: http.MethodGet, Path: GitHubCallbackPath, Summary: "Where GitHub returns after the App is installed",
		Description: "The GitHub App's callback (and setup) URL. Checks the state of the install link and that the person who authorized can " +
			"see the installation, stores the project's connection and redirects to the project's Integrations settings. The state, not a " +
			"session, authenticates the call.",
		Tags: []string{server.TagProjects}, DefaultStatus: http.StatusFound,
	}, s.githubCallback)
}

func (s *Service) githubDeps() (*githubDeps, error) {
	if s.github == nil {
		return nil, huma.Error503ServiceUnavailable("repository connections unavailable")
	}
	return s.github, nil
}

func (s *Service) getRepositoryConnection(ctx context.Context, _ *repositoryConnectionInput) (*repositoryConnectionOutput, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	g, err := s.githubDeps()
	if err != nil {
		return nil, err
	}
	out := &repositoryConnectionOutput{}
	if g.app != nil {
		out.Body.Configured, out.Body.AppSlug = true, g.app.Slug()
	}
	c, err := github.GetConnection(ctx, g.pool, t.ProjectID)
	if errors.Is(err, github.ErrNoConnection) {
		return out, nil
	}
	if err != nil {
		return nil, internalError("repository connection", err)
	}
	by := ""
	if c.ConnectedBy != nil {
		if err := g.pool.QueryRow(ctx, `SELECT COALESCE(NULLIF(name, ''), email::text) FROM users WHERE id = $1`, *c.ConnectedBy).Scan(&by); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, internalError("repository connection", err)
		}
	}
	out.Body.Connection = &RepositoryConnection{
		Provider: github.Provider, Owner: c.Owner, Repo: c.Repo, InstallationID: c.InstallationID, ConnectedAt: c.CreatedAt, ConnectedBy: by,
	}
	return out, nil
}

func (s *Service) startRepositoryConnection(ctx context.Context, _ *repositoryConnectionInput) (*startConnectionOutput, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	g, err := s.githubDeps()
	if err != nil {
		return nil, err
	}
	if g.app == nil {
		return nil, huma.Error409Conflict("GitHub is not set up on this server (integrations.github_app)")
	}
	state, err := g.app.SignState(t.ProjectID, *user)
	if err != nil {
		return nil, internalError("sign state", err)
	}
	out := &startConnectionOutput{}
	out.Body.InstallURL = g.app.InstallURL(state)
	return out, nil
}

func (s *Service) deleteRepositoryConnection(ctx context.Context, _ *repositoryConnectionInput) (*struct{}, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	g, err := s.githubDeps()
	if err != nil {
		return nil, err
	}
	c, found, err := github.DeleteConnection(ctx, g.pool, t.ProjectID)
	if err != nil {
		return nil, internalError("disconnect", err)
	}
	if !found {
		return nil, huma.Error404NotFound("the project has no GitHub connection")
	}
	if g.app != nil {
		g.app.Forget(c.InstallationID)
	}
	return nil, nil
}

// Results of the callback, as ?github= on the settings page.
const (
	callbackConnected    = "connected"
	callbackInvalidState = "invalid_state"
	callbackNotAllowed   = "not_allowed"
	callbackNoRepository = "no_repository"
	callbackFailed       = "failed"
	callbackUnavailable  = "not_configured"
)

func (s *Service) githubCallback(ctx context.Context, in *githubCallbackInput) (*githubCallbackOutput, error) {
	g, err := s.githubDeps()
	if err != nil {
		return nil, err
	}
	back := func(slug, result string) *githubCallbackOutput {
		target := g.uiURL + "/"
		if slug != "" {
			target = g.uiURL + "/project/" + url.PathEscape(slug) + "/settings/integrations?" + url.Values{"github": {result}}.Encode()
		}
		return &githubCallbackOutput{Status: http.StatusFound, Location: target, CacheControl: "no-store", Referrer: "no-referrer"}
	}
	if g.app == nil {
		return back("", callbackUnavailable), nil
	}
	st, err := g.app.VerifyState(in.State)
	if err != nil {
		return back("", callbackInvalidState), nil //nolint:nilerr // a refused callback is a redirect saying why
	}
	var slug string
	var repoLink *string
	err = g.pool.QueryRow(ctx, `SELECT slug, repository_url FROM projects WHERE id = $1 AND deleted_at IS NULL`, st.Project).Scan(&slug, &repoLink)
	if errors.Is(err, pgx.ErrNoRows) {
		return back("", callbackInvalidState), nil
	}
	if err != nil {
		return nil, internalError("callback project", err)
	}
	if in.InstallationID <= 0 || in.Code == "" {
		// A request for an org owner's approval (setup_action=request) has
		// no installation yet; nothing to store.
		return back(slug, callbackNotAllowed), nil
	}
	// The state says who started; the code says who installed. They need
	// not be the same check: the code proves the person at the browser can
	// see this installation, so a forged callback cannot attach another
	// account's installation to the project.
	okUser, err := g.app.UserCanSeeInstallation(ctx, in.Code, in.InstallationID)
	if err != nil {
		return back(slug, callbackFailed), nil //nolint:nilerr // a refused callback is a redirect saying why
	}
	if !okUser {
		return back(slug, callbackNotAllowed), nil
	}
	repo, err := s.connectionRepository(ctx, g.app, in.InstallationID, repoLink)
	switch {
	case errors.Is(err, errNoRepository):
		return back(slug, callbackNoRepository), nil
	case err != nil:
		return back(slug, callbackFailed), nil //nolint:nilerr // a refused callback is a redirect saying why
	}
	user := st.User
	if _, err := github.SaveConnection(ctx, g.pool, github.Connection{
		ProjectID: st.Project, InstallationID: in.InstallationID, Owner: repo.Owner, Repo: repo.Name, ConnectedBy: &user,
	}); err != nil {
		return nil, internalError("save connection", err)
	}
	return back(slug, callbackConnected), nil
}

var errNoRepository = errors.New("no repository")

// connectionRepository is the repository a connection reads: the project's
// repository link when it is on the App's GitHub and the installation can
// read it, else the installation's first repository.
func (s *Service) connectionRepository(ctx context.Context, app *github.App, installation int64, link *string) (github.Repository, error) {
	repos, err := app.InstallationRepositories(ctx, installation)
	if err != nil {
		return github.Repository{}, err
	}
	if want, ok := github.RepositoryOf(link, app.WebURL()); ok {
		for _, r := range repos {
			if strings.EqualFold(r.Owner, want.Owner) && strings.EqualFold(r.Name, want.Name) {
				return r, nil
			}
		}
		// The link names a repository the installation cannot read.
		return github.Repository{}, errNoRepository
	}
	if len(repos) == 0 {
		return github.Repository{}, errNoRepository
	}
	return repos[0], nil
}
