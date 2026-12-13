package query

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/projects"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/suspects"
)

// AppRepositoryPath is the repository and path mapping of an app, which its
// source links are built from.
const AppRepositoryPath = server.APIPrefix + "/apps/{id}/repository"

// PathMappingChecker checks an app's path mapping against the repository it
// picked from its organization's Repository connection; nil without one.
// *suspects.Job satisfies it.
type PathMappingChecker interface {
	CheckPathMapping(ctx context.Context, app uuid.UUID) (*suspects.PathCheck, error)
}

// WithPathMappingCheck checks the path mapping each time an app's
// repository settings are saved, and answers what it found.
func (s *Service) WithPathMappingCheck(c PathMappingChecker) *Service {
	s.pathCheck = c
	return s
}

type putAppRepositoryInput struct {
	ID   string `path:"id" format:"uuid" doc:"The app's id."`
	Body struct {
		RepositoryURL string `json:"repository_url,omitempty" maxLength:"2048" doc:"The https URL of the app's repository, e.g. https://github.com/acme/shop. Empty means the app uses the project's repository."`
		PathFrom      string `json:"path_from,omitempty" maxLength:"256" doc:"The prefix of the paths in the app's stacks to replace, e.g. /app/. Empty matches every path."`
		PathTo        string `json:"path_to,omitempty" maxLength:"256" doc:"The repository path that replaces path_from, e.g. services/payments/. Empty drops the prefix."`
	}
}

func registerAppRepository(api huma.API, s *Service, guard ProjectAuthorizer) {
	huma.Register(api, huma.Operation{
		OperationID: "put-app-repository",
		Method:      http.MethodPut,
		Path:        AppRepositoryPath,
		Summary:     "Replace the repository and path mapping of an app",
		Description: "Sets the repository the app's source links point at (empty: the project's) and the path mapping from the stack paths to the repository paths (empty: none). " +
			"Needs a user session with `manage_capture` on the app's project (project admins, organization owners and admins; 403 for other members). " +
			"Audited as `app_settings.updated`. An unknown app, or one in another project, answers 404. " +
			"When the app picked its repository from a Repository connection, the mapping is checked: the top in-app frame of the app's latest Issue is looked up at its commit, and `path_check` says whether frames match this mapping.",
		Tags:     []string{server.TagProjects},
		Security: []map[string][]string{{authn.SchemeSession: {}}},
	}, func(ctx context.Context, in *putAppRepositoryInput) (*appSettingsOutput, error) {
		return s.putAppRepository(ctx, guard, in)
	})
}

func (s *Service) putAppRepository(ctx context.Context, projectsAuthz ProjectAuthorizer, in *putAppRepositoryInput) (*appSettingsOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return nil, huma.Error401Unauthorized("a user session is required")
	}
	store, err := s.appSettingsStore()
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("app not found")
	}
	app, err := store.GetSettingsApp(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("app not found")
	}
	if err != nil {
		return nil, internalError("app lookup", err)
	}
	target, err := authorizeManage(ctx, projectsAuthz, p, app)
	if err != nil {
		return nil, err
	}
	repo, err := projects.NormalizeRepositoryURL(in.Body.RepositoryURL, true)
	if err != nil {
		var bad *projects.RepositoryURLError
		if errors.As(err, &bad) {
			return nil, huma.Error422UnprocessableEntity(bad.Reason)
		}
		return nil, internalError("repository url", err)
	}
	var own *string
	if repo != "" {
		own = &repo
	}
	var row db.UpdateAppRepositoryRow
	var cur db.GetAppSettingsRow
	if err := audited(ctx, s, target, store, func(q *db.Queries) AppSettingsStore { return q }, func(store AppSettingsStore) (*audit.Event, error) {
		var err error
		if cur, err = store.GetAppSettings(ctx, db.GetAppSettingsParams{ID: app.ID, ProjectID: app.ProjectID}); errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error404NotFound("app not found")
		} else if err != nil {
			return nil, internalError("app settings", err)
		}
		row, err = store.UpdateAppRepository(ctx, db.UpdateAppRepositoryParams{ID: app.ID, RepositoryUrl: own, PathFrom: in.Body.PathFrom, PathTo: in.Body.PathTo})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error404NotFound("app not found")
		}
		if err != nil {
			return nil, internalError("save app repository", err)
		}
		changes := audit.Diff(
			map[string]any{"repository_url": cur.RepositoryUrl, "path_from": cur.PathFrom, "path_to": cur.PathTo},
			map[string]any{"repository_url": row.RepositoryUrl, "path_from": row.PathFrom, "path_to": row.PathTo})
		if changes == nil {
			return nil, nil
		}
		return &audit.Event{Kind: audit.AppSettingsUpdated, Target: settingsAppTarget(app.ID, app.Slug), Changes: changes}, nil
	}); err != nil {
		return nil, err
	}
	out := &appSettingsOutput{Body: toAppSettings(row.ID, cur.LatencyThresholdMs, row.RepositoryUrl, cur.ProjectRepositoryUrl, row.PathFrom, row.PathTo)}
	if s.pathCheck != nil {
		check, err := s.pathCheck.CheckPathMapping(ctx, app.ID)
		if err != nil {
			check = &suspects.PathCheck{State: suspects.PathUnchecked, Reason: "The mapping could not be checked"}
		}
		out.Body.PathCheck = check
	}
	return out, nil
}
