package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/repoconn"
)

// Paths of the Repository connection endpoints.
const (
	InstanceGitHubAppPath         = server.APIPrefix + "/instance/github-app"
	InstanceGitHubAppManifestPath = InstanceGitHubAppPath + "/manifest"
	RepositoryConnectionPath      = OrgPath + "/repository-connection"
	RepositoryConnectionGitHub    = RepositoryConnectionPath + "/github"
	RepositoryConnectionGitLab    = RepositoryConnectionPath + "/gitlab"
	GitLabAuthorizePath           = RepositoryConnectionGitLab + "/authorize"
	AppConnectedRepositoriesPath  = server.APIPrefix + "/apps/{id}/connected-repositories"
	AppConnectedRepositoryPath    = server.APIPrefix + "/apps/{id}/connected-repository"
)

// RepositoryService is what the Repository connection endpoints need;
// *repoconn.Service satisfies it.
type RepositoryService interface {
	App(ctx context.Context) (*repoconn.GitHubApp, error)
	StartManifest(ctx context.Context, user uuid.UUID, baseURL, uiURL string) (repoconn.ManifestStart, error)
	CompleteManifest(ctx context.Context, user uuid.UUID, code, state string) (repoconn.GitHubApp, error)
	InstallURL(ctx context.Context, user, org uuid.UUID, orgSlug string) (string, error)
	Connect(ctx context.Context, user, org uuid.UUID, installationID int64, code, state string) (repoconn.Connection, error)
	AuthorizeGitLab(ctx context.Context, user, org uuid.UUID, orgSlug, baseURL, applicationID, secret, redirectURI string) (string, error)
	ConnectGitLab(ctx context.Context, user, org uuid.UUID, code, state string) (repoconn.Connection, error)
	Disconnect(ctx context.Context, user, org uuid.UUID) error
	Check(ctx context.Context, org uuid.UUID) (repoconn.Connection, error)
	Connection(ctx context.Context, org uuid.UUID) (repoconn.Connection, error)
	Repositories(ctx context.Context, org uuid.UUID) ([]repoconn.Repository, error)
	AppByID(ctx context.Context, id uuid.UUID) (repoconn.App, error)
	SelectRepository(ctx context.Context, actor uuid.UUID, app repoconn.App, fullName string) error
}

// InstanceAdmins tells whether a user administers the install;
// *repoconn.Admins satisfies it.
type InstanceAdmins interface {
	IsInstanceAdmin(ctx context.Context, user uuid.UUID) (bool, error)
}

// GitHubAppBody is the install's GitHub App. Its private key and webhook
// secret are never returned.
type GitHubAppBody struct {
	Created   bool       `json:"created" doc:"Whether the install has created its GitHub App."`
	BaseURL   string     `json:"base_url,omitempty" format:"uri" doc:"The GitHub host the App lives on: https://github.com or an Enterprise Server's origin."`
	AppID     int64      `json:"app_id,omitempty" doc:"The App's id on GitHub."`
	Slug      string     `json:"slug,omitempty" doc:"The App's slug on GitHub."`
	HTMLURL   string     `json:"html_url,omitempty" format:"uri" doc:"The App's page on GitHub."`
	CreatedAt *time.Time `json:"created_at,omitempty"`
}

// GitHubAppOutput is the response of the GitHub App operations.
type GitHubAppOutput struct {
	Body GitHubAppBody
}

// ManifestStartInput is the request of POST
// /api/v1/instance/github-app/manifest.
type ManifestStartInput struct {
	Body struct {
		BaseURL string `json:"base_url" minLength:"1" maxLength:"2048" doc:"The GitHub host to create the App on: https://github.com, or the origin of a GitHub Enterprise Server (no path; http only for localhost)."`
	}
}

// ManifestStartOutput is what the console submits to GitHub to create the App.
type ManifestStartOutput struct {
	Body struct {
		PostURL  string `json:"post_url" format:"uri" doc:"Where to POST the manifest to, as a form field named manifest."`
		Manifest string `json:"manifest" doc:"The App manifest, a JSON document, as the manifest form field's value. Webhooks are off."`
	}
}

// ManifestCompleteInput is the request of POST /api/v1/instance/github-app.
type ManifestCompleteInput struct {
	Body struct {
		Code  string `json:"code" minLength:"1" maxLength:"256" doc:"The temporary code GitHub redirected back with."`
		State string `json:"state" minLength:"1" maxLength:"2048" doc:"The state GitHub redirected back with."`
	}
}

// RepositoryConnectionBody is an organization's Repository connection.
type RepositoryConnectionBody struct {
	Kind           string     `json:"kind" enum:"github,gitlab" doc:"The host kind."`
	BaseURL        string     `json:"base_url" format:"uri"`
	InstallationID int64      `json:"installation_id" doc:"The GitHub installation; 0 for GitLab."`
	AccountLogin   string     `json:"account_login" doc:"The GitHub account the App is installed on, or the GitLab user who authorized the OAuth application."`
	Status         string     `json:"status" enum:"active,broken" doc:"broken: GitHub no longer honours the installation, or GitLab refused to refresh the token, so repositories cannot be read; connect again."`
	BrokenAt       *time.Time `json:"broken_at" required:"true" nullable:"true"`
	CreatedAt      time.Time  `json:"created_at"`
}

// RepositoryConnectionState is the response of GET
// /api/v1/orgs/{slug}/repository-connection.
type RepositoryConnectionState struct {
	GitHubApp         GitHubAppBody             `json:"github_app" doc:"The install's GitHub App; created false is the setup gap an instance admin closes."`
	InstallURL        *string                   `json:"install_url" required:"true" nullable:"true" format:"uri" doc:"Where an organization admin installs the App on selected repositories; null until the App is created."`
	Connection        *RepositoryConnectionBody `json:"connection,omitempty" doc:"The organization's connection; absent when it has none."`
	GitLabRedirectURI string                    `json:"gitlab_redirect_uri" format:"uri" doc:"The redirect URI to register the GitLab OAuth application with (scope read_api)."`
}

// RepositoryConnectionOutput is the response of GET
// /api/v1/orgs/{slug}/repository-connection.
type RepositoryConnectionOutput struct {
	Body RepositoryConnectionState
}

// ConnectRepositoryInput is the request of POST
// /api/v1/orgs/{slug}/repository-connection/github.
type ConnectRepositoryInput struct {
	OrgSlugInput
	Body struct {
		InstallationID int64  `json:"installation_id" minimum:"1" doc:"The installation GitHub redirected back with."`
		Code           string `json:"code" minLength:"1" maxLength:"256" doc:"The code of the user authorization GitHub redirected back with: the installing admin authorized the App as their GitHub user, which proves they can access the installation."`
		State          string `json:"state" minLength:"1" maxLength:"2048" doc:"The state GitHub redirected back with (the install_url's)."`
	}
}

// GitLabAuthorizeInput is the request of POST
// /api/v1/orgs/{slug}/repository-connection/gitlab/authorize.
type GitLabAuthorizeInput struct {
	OrgSlugInput
	Body struct {
		BaseURL       string `json:"base_url" minLength:"1" maxLength:"2048" doc:"The GitLab: https://gitlab.com or a self-managed instance's origin (no path; http only for localhost)."`
		ApplicationID string `json:"application_id" minLength:"1" maxLength:"512" doc:"The OAuth application's id."`
		Secret        string `json:"secret" minLength:"1" maxLength:"512" doc:"The OAuth application's secret. Stored encrypted; never returned."`
	}
}

// GitLabAuthorizeBody is where the console sends the admin to authorize.
type GitLabAuthorizeBody struct {
	AuthorizeURL string `json:"authorize_url" format:"uri" doc:"GitLab's authorization page for the application, asking for read_api. GitLab redirects back to gitlab_redirect_uri with a code and the state."`
}

// ConnectGitLabInput is the request of POST
// /api/v1/orgs/{slug}/repository-connection/gitlab.
type ConnectGitLabInput struct {
	OrgSlugInput
	Body struct {
		Code  string `json:"code" minLength:"1" maxLength:"512" doc:"The authorization code GitLab redirected back with."`
		State string `json:"state" minLength:"1" maxLength:"4096" doc:"The state GitLab redirected back with (the authorize_url's)."`
	}
}

// ConnectedRepository is a repository the connection grants.
type ConnectedRepository struct {
	FullName string `json:"full_name" doc:"owner/name on GitHub; the project's full path (group/subgroup/project) on GitLab."`
	HTMLURL  string `json:"html_url" format:"uri"`
	Private  bool   `json:"private"`
}

// AppRepositoriesBody is the repositories an app can pick from.
type AppRepositoriesBody struct {
	Connection   string                `json:"connection" enum:"none,active,broken" doc:"none: the organization has no Repository connection; broken: GitHub or GitLab no longer honours it."`
	Selected     *string               `json:"selected" required:"true" nullable:"true" doc:"The repository the app picked (owner/name); null when none, which leaves its own or the project's repository URL."`
	Repositories []ConnectedRepository `json:"repositories" doc:"The repositories the connection grants; empty unless the connection is active."`
}

// AppRepositoriesOutput is the response of the app repository operations.
type AppRepositoriesOutput struct {
	Body AppRepositoriesBody
}

// AppRepositoriesInput names the app by id.
type AppRepositoriesInput struct {
	ID string `path:"id" format:"uuid" doc:"The app's id."`
}

// PutConnectedRepositoryInput is the request of PUT
// /api/v1/apps/{id}/connected-repository.
type PutConnectedRepositoryInput struct {
	AppRepositoriesInput
	Body struct {
		Repository string `json:"repository" maxLength:"512" doc:"The repository to pick, owner/name, from the ones the connection grants. Empty clears the pick."`
	}
}

// RepositoryConnections serves the Repository connection endpoints.
type RepositoryConnections struct {
	svc    RepositoryService
	guard  *authz.Guard
	admins InstanceAdmins
	uiURL  string
	logger *slog.Logger
}

// NewRepositoryConnections returns the Repository connection endpoints over
// svc. admins decides who creates the GitHub App; uiURL is the console's
// origin GitHub redirects back to.
func NewRepositoryConnections(svc RepositoryService, guard *authz.Guard, admins InstanceAdmins, uiURL string, logger *slog.Logger) *RepositoryConnections {
	return &RepositoryConnections{svc: svc, guard: guard, admins: admins, uiURL: uiURL, logger: logger}
}

// Register mounts the operations. They declare the session scheme, so
// authn.Middleware must be installed on api before.
func (r *RepositoryConnections) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	admin := "Needs an instance admin: a signed-in user whose email is in `identity.instance_admins` (empty by default), so an organization owner gets 403 `forbidden` unless listed. "
	orgAdmin := "Needs an organization owner or admin (403 `forbidden` otherwise, 404 `not_found` for an organization the user cannot view). "
	common := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeInternal}

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-instance-github-app", Method: http.MethodGet, Path: InstanceGitHubAppPath,
		Summary:     "Get the install's GitHub App",
		Description: "Returns whether the install has created its GitHub App, and which. The private key and webhook secret are never returned. " + admin,
		Tags:        []string{server.TagOrganizations}, Security: security,
	}, common...), r.getApp)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "start-github-app-manifest", Method: http.MethodPost, Path: InstanceGitHubAppManifestPath,
		Summary: "Start creating the install's GitHub App",
		Description: "Returns the App manifest and the GitHub URL the console POSTs it to (GitHub's manifest flow), on github.com or a GitHub Enterprise Server base URL. Webhooks are off. " + admin +
			"Answers `github_app_exists` (409) once the App is created and `invalid_request` for an unusable base URL.",
		Tags: []string{server.TagOrganizations}, Security: security,
	}, append(common, identity.CodeInvalidRequest, identity.CodeGitHubAppExists)...), r.startManifest)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "create-instance-github-app", Method: http.MethodPost, Path: InstanceGitHubAppPath, DefaultStatus: http.StatusCreated,
		Summary: "Finish creating the install's GitHub App",
		Description: "Exchanges the code GitHub redirected back with for the App's id, private key and webhook secret, stored encrypted with the key-encryption key and never returned. " + admin +
			"Audited as `github_app.created`. Answers `invalid_state` (400) for a state that is not this admin's or expired, and `invalid_request` for a code GitHub does not know.",
		Tags: []string{server.TagOrganizations}, Security: security,
	}, append(common, identity.CodeInvalidRequest, identity.CodeInvalidState, identity.CodeGitHubAppExists, identity.CodeGitHubUnavailable)...), r.completeManifest)

	guard := huma.Middlewares{r.guard.RequireOrg(api, authz.OrgManage)}
	orgErrs := append(common, identity.CodeNotFound, identity.CodeAuthzUnavailable)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-repository-connection", Method: http.MethodGet, Path: RepositoryConnectionPath,
		Summary: "Get the organization's Repository connection",
		Description: "Returns the install's GitHub App state, where to install it, and the organization's connection. A connection is confirmed with GitHub on every read: an uninstalled or suspended installation shows as `broken`. " +
			orgAdmin,
		Tags: []string{server.TagOrganizations}, Security: security, Middlewares: guard,
	}, orgErrs...), r.getConnection)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "connect-repository-github", Method: http.MethodPost, Path: RepositoryConnectionGitHub, DefaultStatus: http.StatusCreated,
		Summary: "Connect the organization's GitHub installation",
		Description: "Makes the installation GitHub redirected back with the organization's Repository connection, after confirming it with GitHub and that the admin's GitHub user, through the user authorization `code`, can access it. " + orgAdmin +
			"Answers `github_app_not_created` (409), `invalid_state` (400), `invalid_request` (400) for a code GitHub does not know, `installation_not_found` (422) for an installation GitHub does not know or the admin's GitHub user cannot access, and `installation_taken` (409). Audited as `repository_connection.created`.",
		Tags: []string{server.TagOrganizations}, Security: security, Middlewares: guard,
	}, append(orgErrs, identity.CodeGitHubAppNotCreated, identity.CodeInvalidState, identity.CodeInvalidRequest, identity.CodeInstallationNotFound, identity.CodeInstallationTaken, identity.CodeGitHubUnavailable)...), r.connect)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "authorize-repository-gitlab", Method: http.MethodPost, Path: GitLabAuthorizePath,
		Summary: "Start connecting the organization's GitLab",
		Description: "Returns GitLab's authorization page for the organization's OAuth application (instance- or group-owned on self-managed, group- or user-owned on GitLab.com; registered with `gitlab_redirect_uri` and scope `read_api`). " +
			"The application's id and secret wait on the server, the secret encrypted with the key-encryption key, for an hour; the state carries only an opaque id, used once. " + orgAdmin + "Answers `invalid_request` for an unusable base URL.",
		Tags: []string{server.TagOrganizations}, Security: security, Middlewares: guard,
	}, append(orgErrs, identity.CodeInvalidRequest)...), r.authorizeGitLab)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "connect-repository-gitlab", Method: http.MethodPost, Path: RepositoryConnectionGitLab, DefaultStatus: http.StatusCreated,
		Summary: "Connect the organization's GitLab",
		Description: "Exchanges the code GitLab redirected back with for the application's tokens, stored encrypted with the key-encryption key and refreshed as they expire, and makes it the organization's Repository connection (replacing any other). " + orgAdmin +
			"Answers `invalid_state` (400), `invalid_request` (400) for a code or application GitLab refuses, and `gitlab_unavailable` (502). Audited as `repository_connection.created`.",
		Tags: []string{server.TagOrganizations}, Security: security, Middlewares: guard,
	}, append(orgErrs, identity.CodeInvalidState, identity.CodeInvalidRequest, identity.CodeGitLabUnavailable)...), r.connectGitLab)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "delete-repository-connection", Method: http.MethodDelete, Path: RepositoryConnectionPath, DefaultStatus: http.StatusNoContent,
		Summary: "Remove the organization's Repository connection",
		Description: "Removes the connection, its stored credentials and the repositories the organization's apps picked from it. Nothing changes on the host: a GitHub App stays installed and a GitLab OAuth application stays authorized until the organization removes them there. " + orgAdmin +
			"Answers `repository_connection_not_found` (409) without one. Audited as `repository_connection.removed`.",
		Tags: []string{server.TagOrganizations}, Security: security, Middlewares: guard,
	}, append(orgErrs, identity.CodeRepositoryConnectionNotFound)...), r.disconnect)

	appErrs := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-app-connected-repositories", Method: http.MethodGet, Path: AppConnectedRepositoriesPath,
		Summary: "List the repositories an app can pick",
		Description: "Returns the repositories the organization's Repository connection grants and the one the app picked. Needs `manage_capture` on the app's project (project admins, organization owners and admins). " +
			"An unknown app, or one in a project the caller cannot view, answers 404.",
		Tags: []string{server.TagProjects}, Security: security,
	}, append(appErrs, identity.CodeGitHubUnavailable, identity.CodeGitLabUnavailable)...), r.listForApp)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "put-app-connected-repository", Method: http.MethodPut, Path: AppConnectedRepositoryPath,
		Summary: "Pick an app's repository from the connection",
		Description: "Picks the repository the app's source links point at, from the ones the connection grants; it replaces the app's repository URL and the project's. An empty `repository` clears the pick. " +
			"Needs `manage_capture` on the app's project. Answers `repository_connection_not_found` (409) without a connection, `repository_connection_broken` (409) for a broken one and `repository_not_connected` (422) for a repository it does not grant. Audited as `app_settings.updated`.",
		Tags: []string{server.TagProjects}, Security: security,
	}, append(appErrs, identity.CodeRepositoryConnectionNotFound, identity.CodeRepositoryConnectionBroken, identity.CodeRepositoryNotConnected, identity.CodeGitHubUnavailable, identity.CodeGitLabUnavailable)...), r.pick)
}

// instanceAdmin returns the signed-in user, who must be an instance admin.
func (r *RepositoryConnections) instanceAdmin(ctx context.Context) (uuid.UUID, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	ok := false
	if r.admins != nil {
		if ok, err = r.admins.IsInstanceAdmin(ctx, uid); err != nil {
			r.logger.ErrorContext(ctx, "check instance admin", "error", err)
			return uuid.Nil, identity.Err(identity.CodeInternal)
		}
	}
	if !ok {
		return uuid.Nil, identity.Err(identity.CodeForbidden)
	}
	return uid, nil
}

// problem is the API error for err from op, a call to the host of kind.
func (r *RepositoryConnections) problem(ctx context.Context, kind repoconn.Kind, op string, err error) error {
	unavailable := identity.CodeGitHubUnavailable
	if kind == repoconn.KindGitLab {
		unavailable = identity.CodeGitLabUnavailable
	}
	switch {
	case errors.Is(err, repoconn.ErrNoApp):
		return identity.Err(identity.CodeGitHubAppNotCreated)
	case errors.Is(err, repoconn.ErrAppExists):
		return identity.Err(identity.CodeGitHubAppExists)
	case errors.Is(err, repoconn.ErrBadState):
		return identity.Err(identity.CodeInvalidState)
	case errors.Is(err, repoconn.ErrInvalid):
		return identity.Err(identity.CodeInvalidRequest)
	case errors.Is(err, repoconn.ErrInstallationNotFound):
		return identity.Err(identity.CodeInstallationNotFound)
	case errors.Is(err, repoconn.ErrInstallationTaken):
		return identity.Err(identity.CodeInstallationTaken)
	case errors.Is(err, repoconn.ErrNotConnected):
		return identity.Err(identity.CodeRepositoryConnectionNotFound)
	case errors.Is(err, repoconn.ErrBroken):
		return identity.Err(identity.CodeRepositoryConnectionBroken)
	case errors.Is(err, repoconn.ErrRepositoryNotConnected):
		return identity.Err(identity.CodeRepositoryNotConnected)
	case errors.Is(err, repoconn.ErrUnknownApp):
		return identity.Err(identity.CodeNotFound)
	case errors.Is(err, repoconn.ErrRateLimited):
		return identity.Err(unavailable)
	}
	var up *repoconn.UpstreamError
	if errors.As(err, &up) {
		r.logger.WarnContext(ctx, op, "status", up.Status, "message", up.Message)
		return identity.Err(unavailable)
	}
	r.logger.ErrorContext(ctx, op, "error", err)
	return identity.Err(identity.CodeInternal)
}

func toGitHubAppBody(a *repoconn.GitHubApp) GitHubAppBody {
	if a == nil {
		return GitHubAppBody{}
	}
	at := a.CreatedAt.UTC()
	return GitHubAppBody{Created: true, BaseURL: a.BaseURL, AppID: a.AppID, Slug: a.Slug, HTMLURL: a.HTMLURL, CreatedAt: &at}
}

func (r *RepositoryConnections) getApp(ctx context.Context, _ *struct{}) (*GitHubAppOutput, error) {
	if _, err := r.instanceAdmin(ctx); err != nil {
		return nil, err
	}
	app, err := r.svc.App(ctx)
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitHub, "get github app", err)
	}
	return &GitHubAppOutput{Body: toGitHubAppBody(app)}, nil
}

func (r *RepositoryConnections) startManifest(ctx context.Context, in *ManifestStartInput) (*ManifestStartOutput, error) {
	uid, err := r.instanceAdmin(ctx)
	if err != nil {
		return nil, err
	}
	start, err := r.svc.StartManifest(ctx, uid, in.Body.BaseURL, r.uiURL)
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitHub, "start github app manifest", err)
	}
	out := &ManifestStartOutput{}
	out.Body.PostURL, out.Body.Manifest = start.PostURL, start.Manifest
	return out, nil
}

func (r *RepositoryConnections) completeManifest(ctx context.Context, in *ManifestCompleteInput) (*GitHubAppOutput, error) {
	uid, err := r.instanceAdmin(ctx)
	if err != nil {
		return nil, err
	}
	app, err := r.svc.CompleteManifest(ctx, uid, in.Body.Code, in.Body.State)
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitHub, "complete github app manifest", err)
	}
	return &GitHubAppOutput{Body: toGitHubAppBody(&app)}, nil
}

func toConnectionBody(c repoconn.Connection) *RepositoryConnectionBody {
	var broken *time.Time
	if c.BrokenAt != nil {
		t := c.BrokenAt.UTC()
		broken = &t
	}
	return &RepositoryConnectionBody{
		Kind: string(c.Kind), BaseURL: c.BaseURL, InstallationID: c.InstallationID, AccountLogin: c.AccountLogin,
		Status: c.Status, BrokenAt: broken, CreatedAt: c.CreatedAt.UTC(),
	}
}

func (r *RepositoryConnections) getConnection(ctx context.Context, in *OrgSlugInput) (*RepositoryConnectionOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	t, _ := authz.TargetFromContext(ctx)
	app, err := r.svc.App(ctx)
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitHub, "get github app", err)
	}
	out := &RepositoryConnectionOutput{Body: RepositoryConnectionState{GitHubApp: toGitHubAppBody(app), GitLabRedirectURI: repoconn.GitLabRedirectURI(r.uiURL)}}
	if app != nil {
		// A GitHub App is public on GitHub, so its base URL and slug are no
		// secret; the private parts never leave the server.
		u, err := r.svc.InstallURL(ctx, uid, t.OrgID, in.Slug)
		if err != nil {
			return nil, r.problem(ctx, repoconn.KindGitHub, "install url", err)
		}
		out.Body.InstallURL = &u
	}
	c, err := r.svc.Check(ctx, t.OrgID)
	switch {
	case errors.Is(err, repoconn.ErrNotConnected):
		return out, nil
	case err != nil:
		// GitHub could not be asked: show what was last known.
		r.logger.WarnContext(ctx, "check repository connection", "error", err)
		if c, err = r.svc.Connection(ctx, t.OrgID); err != nil {
			return nil, r.problem(ctx, repoconn.KindGitHub, "get repository connection", err)
		}
	}
	out.Body.Connection = toConnectionBody(c)
	return out, nil
}

func (r *RepositoryConnections) connect(ctx context.Context, in *ConnectRepositoryInput) (*struct {
	Body RepositoryConnectionBody
}, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	t, _ := authz.TargetFromContext(ctx)
	c, err := r.svc.Connect(ctx, uid, t.OrgID, in.Body.InstallationID, in.Body.Code, in.Body.State)
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitHub, "connect repository", err)
	}
	return &struct{ Body RepositoryConnectionBody }{Body: *toConnectionBody(c)}, nil
}

func (r *RepositoryConnections) authorizeGitLab(ctx context.Context, in *GitLabAuthorizeInput) (*struct{ Body GitLabAuthorizeBody }, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	t, _ := authz.TargetFromContext(ctx)
	u, err := r.svc.AuthorizeGitLab(ctx, uid, t.OrgID, in.Slug, in.Body.BaseURL, in.Body.ApplicationID, in.Body.Secret, repoconn.GitLabRedirectURI(r.uiURL))
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitLab, "authorize gitlab", err)
	}
	return &struct{ Body GitLabAuthorizeBody }{Body: GitLabAuthorizeBody{AuthorizeURL: u}}, nil
}

func (r *RepositoryConnections) connectGitLab(ctx context.Context, in *ConnectGitLabInput) (*struct {
	Body RepositoryConnectionBody
}, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	t, _ := authz.TargetFromContext(ctx)
	c, err := r.svc.ConnectGitLab(ctx, uid, t.OrgID, in.Body.Code, in.Body.State)
	if err != nil {
		return nil, r.problem(ctx, repoconn.KindGitLab, "connect gitlab", err)
	}
	return &struct{ Body RepositoryConnectionBody }{Body: *toConnectionBody(c)}, nil
}

func (r *RepositoryConnections) disconnect(ctx context.Context, _ *OrgSlugInput) (*struct{}, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	t, _ := authz.TargetFromContext(ctx)
	if err := r.svc.Disconnect(ctx, uid, t.OrgID); err != nil {
		return nil, r.problem(ctx, repoconn.KindGitHub, "disconnect repository", err)
	}
	return nil, nil
}

// authorizeApp resolves the app and checks manage_capture on its project.
func (r *RepositoryConnections) authorizeApp(ctx context.Context, id string) (repoconn.App, uuid.UUID, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return repoconn.App{}, uuid.Nil, identity.Err(identity.CodeUnauthenticated)
	}
	appID, err := uuid.Parse(id)
	if err != nil {
		return repoconn.App{}, uuid.Nil, identity.Err(identity.CodeNotFound)
	}
	app, err := r.svc.AppByID(ctx, appID)
	if err != nil {
		return repoconn.App{}, uuid.Nil, r.problem(ctx, repoconn.KindGitHub, "resolve app", err)
	}
	t, err := r.guard.AuthorizeProject(ctx, p, app.ProjectSlug, authz.ProjectManageCapture)
	switch {
	case err == nil && t.ProjectID == app.ProjectID:
		return app, p.UserID, nil
	case err == nil, errors.Is(err, authz.ErrNoResource):
		return repoconn.App{}, uuid.Nil, identity.Err(identity.CodeNotFound)
	case errors.Is(err, authz.ErrForbidden):
		return repoconn.App{}, uuid.Nil, identity.Err(identity.CodeForbidden)
	case errors.Is(err, authz.ErrUnavailable):
		return repoconn.App{}, uuid.Nil, identity.ErrRetryAfter(identity.CodeAuthzUnavailable, time.Second)
	default:
		r.logger.ErrorContext(ctx, "authorize app repository", "error", err)
		return repoconn.App{}, uuid.Nil, identity.Err(identity.CodeInternal)
	}
}

func (r *RepositoryConnections) appRepositories(ctx context.Context, app repoconn.App) (*AppRepositoriesOutput, error) {
	out := &AppRepositoriesOutput{Body: AppRepositoriesBody{Connection: "none", Repositories: []ConnectedRepository{}}}
	if app.Repository != "" {
		out.Body.Selected = &app.Repository
	}
	repos, err := r.svc.Repositories(ctx, app.OrgID)
	switch {
	case errors.Is(err, repoconn.ErrNotConnected):
		return out, nil
	case errors.Is(err, repoconn.ErrBroken):
		out.Body.Connection = repoconn.StatusBroken
		return out, nil
	case err != nil:
		return nil, r.hostProblem(ctx, app.OrgID, "list repositories", err)
	}
	out.Body.Connection = repoconn.StatusActive
	for _, repo := range repos {
		out.Body.Repositories = append(out.Body.Repositories, ConnectedRepository{FullName: repo.FullName, HTMLURL: repo.HTMLURL, Private: repo.Private})
	}
	return out, nil
}

func (r *RepositoryConnections) listForApp(ctx context.Context, in *AppRepositoriesInput) (*AppRepositoriesOutput, error) {
	app, _, err := r.authorizeApp(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	return r.appRepositories(ctx, app)
}

func (r *RepositoryConnections) pick(ctx context.Context, in *PutConnectedRepositoryInput) (*AppRepositoriesOutput, error) {
	app, uid, err := r.authorizeApp(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if err := r.svc.SelectRepository(ctx, uid, app, in.Body.Repository); err != nil {
		return nil, r.hostProblem(ctx, app.OrgID, "select repository", err)
	}
	app.Repository = in.Body.Repository
	return r.appRepositories(ctx, app)
}

// hostProblem is problem for a call to the host of the organization's
// connection; a connection that cannot be read answers for itself.
func (r *RepositoryConnections) hostProblem(ctx context.Context, org uuid.UUID, op string, err error) error {
	kind, kerr := r.kindOf(ctx, org)
	if kerr != nil {
		return r.problem(ctx, kind, "read repository connection", kerr)
	}
	return r.problem(ctx, kind, op, err)
}

// kindOf is the host kind of the organization's connection.
func (r *RepositoryConnections) kindOf(ctx context.Context, org uuid.UUID) (repoconn.Kind, error) {
	c, err := r.svc.Connection(ctx, org)
	return c.Kind, err
}
