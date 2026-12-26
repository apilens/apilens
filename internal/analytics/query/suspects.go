package query

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/projects"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/github"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// Suspect commits and the GitHub connection (ADR 0026). The issues upkeep
// works out an Issue's suspect commit and stores it (internal/features/issues,
// suspects.go); these operations read it on the Issue, the Incident it
// caused and the release, and let a person dismiss it. The GitHub connection
// is optional: without it suspects are found by file in the commits CI sent.

// Suspect is the commit most likely to have introduced an Issue.
type Suspect struct {
	SHA            string     `json:"sha" doc:"The commit sha."`
	ShortSHA       string     `json:"short_sha" doc:"Its first 7 characters."`
	Message        string     `json:"message" doc:"The commit message."`
	AuthorName     string     `json:"author_name" doc:"The commit author's name."`
	AuthorEmail    string     `json:"author_email" doc:"The commit author's email."`
	CommittedAt    *time.Time `json:"committed_at" required:"true" nullable:"true" doc:"When it was committed, when known."`
	FilesChanged   int        `json:"files_changed" doc:"How many files the commit changed; 0 when not known (a blamed commit outside the release's commits)."`
	Path           string     `json:"path" doc:"The file of the Issue's top in-app frame, as the stack trace names it."`
	Line           int        `json:"line" doc:"The frame's line."`
	Function       string     `json:"function" doc:"The frame's function."`
	CommitPath     string     `json:"commit_path" doc:"The repository path of that file the commit changed (or blame read)."`
	ReleaseID      *string    `json:"release_id" required:"true" nullable:"true" format:"uuid" doc:"The release whose commits hold it (blame: the release whose head was blamed)."`
	ReleaseVersion string     `json:"release_version" doc:"That release's version."`
	URL            *string    `json:"url" required:"true" nullable:"true" doc:"The commit's web page, from the project's repository link or its GitHub connection; null without either."`
	Source         string     `json:"source" enum:"release_commits,blame" doc:"release_commits: the newest commit of the release (or of the one or two before it) that changed the frame's file. blame: GitHub blame of the frame's line at the release's head commit."`
}

func shortSHA(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

// WithGitHub enables the GitHub connection: app is nil when the server has
// no GitHub App configured (the connection routes then say so), uiURL is
// where the connect callback sends the browser back to.
func (s *Service) WithGitHub(app *github.App, pool db.DBTX, uiURL string) *Service {
	s.github = &githubDeps{app: app, pool: pool, uiURL: strings.TrimRight(uiURL, "/")}
	return s
}

type githubDeps struct {
	app   *github.App
	pool  db.DBTX
	uiURL string
}

// suspectOf reads the stored, not dismissed suspect of an Issue; nil when it
// has none.
func (s *Service) suspectOf(ctx context.Context, q db.DBTX, project, issue uuid.UUID) (*Suspect, error) {
	var (
		sg        Suspect
		releaseID *uuid.UUID
		repoLink  *string
	)
	err := q.QueryRow(ctx, `
		SELECT s.sha, s.message, s.author_name, s.author_email, s.committed_at, s.files_changed, s.path, s.line, s.function, s.commit_path,
			s.release_id, s.release_version, s.source, p.repository_url
		FROM issue_suspects s JOIN projects p ON p.id = s.project_id
		WHERE s.issue_id = $1 AND s.project_id = $2 AND s.sha IS NOT NULL
		  AND NOT EXISTS (SELECT 1 FROM issue_suspect_dismissals d WHERE d.issue_id = s.issue_id AND d.sha = s.sha)`, issue, project).Scan(
		&sg.SHA, &sg.Message, &sg.AuthorName, &sg.AuthorEmail, &sg.CommittedAt, &sg.FilesChanged, &sg.Path, &sg.Line, &sg.Function, &sg.CommitPath,
		&releaseID, &sg.ReleaseVersion, &sg.Source, &repoLink)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("issue suspect", err)
	}
	sg.ShortSHA = shortSHA(sg.SHA)
	sg.ReleaseID = uuidPtr(releaseID)
	if sg.CommittedAt != nil {
		t := sg.CommittedAt.UTC()
		sg.CommittedAt = &t
	}
	if sg.URL, err = s.commitURL(ctx, q, project, repoLink, sg.SHA); err != nil {
		return nil, err
	}
	return &sg, nil
}

// commitURL is a commit's web page: from the project's repository link (its
// commit template), else from its GitHub connection; nil without either.
func (s *Service) commitURL(ctx context.Context, q db.DBTX, project uuid.UUID, repoLink *string, sha string) (*string, error) {
	if tmpl, _ := projects.RepositoryTemplates(repoLink); tmpl != nil {
		u := strings.ReplaceAll(*tmpl, projects.CommitPlaceholder, url.PathEscape(sha))
		return &u, nil
	}
	if s.github == nil || s.github.app == nil {
		return nil, nil
	}
	c, err := github.GetConnection(ctx, q, project)
	if errors.Is(err, github.ErrNoConnection) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("repository connection", err)
	}
	u := s.github.app.CommitURL(c, sha)
	return &u, nil
}

// withIncidentSuspect adds the suspect commit of an Incident's Cause Issue
// to its detail.
func (s *Service) withIncidentSuspect(ctx context.Context, project uuid.UUID) func(*incidentOutput, error) (*incidentOutput, error) {
	return func(out *incidentOutput, err error) (*incidentOutput, error) {
		if err != nil || out.Body.Cause == nil || s.alerts == nil {
			return out, err
		}
		if cause, perr := uuid.Parse(out.Body.Cause.ID); perr == nil {
			if out.Body.Suspect, err = s.suspectOf(ctx, s.alerts.pool, project, cause); err != nil {
				return nil, err
			}
		}
		return out, nil
	}
}

// IssueSuspectDismissPath is "not the cause" on an Issue's suspect commit.
const IssueSuspectDismissPath = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/issues/{issue}/suspect/dismiss"

type dismissSuspectInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Issue   string `path:"issue" format:"uuid" doc:"Issue id."`
	Body    *struct {
		SHA string `json:"sha,omitempty" maxLength:"64" doc:"The suspect commit being dismissed; when set and no longer the Issue's suspect, the call answers 409 so a stale page does not dismiss another commit."`
	}
}

type dismissSuspectOutput struct {
	Body struct {
		SHA string `json:"sha" doc:"The commit dismissed. It is never the Issue's suspect again; the next one, if any, is worked out within a minute or two."`
	}
}

type releaseSuspectsOutput struct {
	Body struct {
		Commits []ReleaseSuspectCommit `json:"commits" doc:"The release's commits that are the suspect of at least one Issue, most Issues first."`
	}
}

// ReleaseSuspectCommit is a commit of a release that Issues point at.
type ReleaseSuspectCommit struct {
	SHA        string   `json:"sha" doc:"The commit sha."`
	IssueCount int      `json:"issue_count" doc:"How many Issues it is the suspect of."`
	IssueIDs   []string `json:"issue_ids" doc:"Those Issues (at most 50), newest first."`
}

func registerSuspects(api huma.API, s *Service, guard *authz.Guard) {
	session := []map[string][]string{{authn.SchemeSession: {}}}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "dismiss-issue-suspect", Method: http.MethodPost, Path: IssueSuspectDismissPath, Summary: "Say an Issue's suspect commit is not the cause",
		Description: "Dismisses the Issue's suspect commit: it is hidden and never chosen for the Issue again, and the next most likely commit " +
			"is looked for. 404 when the Issue has no suspect. Needs a user session with respond_incidents on the project (editors and above).",
		Tags: []string{server.TagProjects}, Security: session, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectRespondIncidents)},
	}, identity.CodeForbidden, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable), s.dismissSuspect)

	huma.Register(api, huma.Operation{
		OperationID: "list-release-suspects", Method: http.MethodGet, Path: "/api/v1/releases/{id}/suspects", Summary: "The commits of a release that are suspect commits",
		Description: "For each commit of the release that is the (not dismissed) suspect commit of Issues, how many and which, so the commit " +
			"list can say \"Suspect for 2 issues\". An unknown release, or another project's, answers 404." + readAccess,
		Tags: []string{"Dashboard"}, Security: security,
	}, s.releaseSuspects)
}

func (s *Service) dismissSuspect(ctx context.Context, in *dismissSuspectInput) (*dismissSuspectOutput, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	pool, err := s.issuePool()
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.Issue)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("issue must be a UUID")
	}
	sg, err := s.suspectOf(ctx, pool, t.ProjectID, id)
	if err != nil {
		return nil, err
	}
	if sg == nil {
		return nil, huma.Error404NotFound("the issue has no suspect commit")
	}
	if in.Body != nil && in.Body.SHA != "" && !strings.EqualFold(in.Body.SHA, sg.SHA) {
		return nil, huma.Error409Conflict("that commit is no longer the issue's suspect")
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO issue_suspect_dismissals (issue_id, sha, dismissed_by) VALUES ($1, $2, $3)
		ON CONFLICT (issue_id, sha) DO NOTHING`, id, sg.SHA, user); err != nil {
		return nil, internalError("dismiss suspect", err)
	}
	if err := issues.RecomputeSuspect(ctx, pool, id); err != nil {
		return nil, internalError("dismiss suspect", err)
	}
	out := &dismissSuspectOutput{}
	out.Body.SHA = sg.SHA
	return out, nil
}

func (s *Service) releaseSuspects(ctx context.Context, in *releaseInput) (*releaseSuspectsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	q, err := s.releaseStore()
	if err != nil {
		return nil, err
	}
	id, err := releaseUUID(in.ID)
	if err != nil {
		return nil, err
	}
	if _, err := q.GetRelease(ctx, db.GetReleaseParams{ID: id, ProjectID: p.ProjectID}); errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("release not found")
	} else if err != nil {
		return nil, internalError("release", err)
	}
	// A suspect counts for the release whose commits it was found in, and
	// for any release whose commits hold it (a blamed commit).
	rows, err := s.releases.Query(ctx, `
		SELECT s.sha, count(*), (array_agg(s.issue_id::text ORDER BY i.last_seen DESC))[1:50]
		FROM issue_suspects s JOIN issues i ON i.id = s.issue_id
		WHERE s.project_id = $1 AND s.sha IS NOT NULL
		  AND (s.release_id = $2 OR s.sha IN (SELECT c.sha FROM release_commits c WHERE c.release_id = $2))
		  AND NOT EXISTS (SELECT 1 FROM issue_suspect_dismissals d WHERE d.issue_id = s.issue_id AND d.sha = s.sha)
		GROUP BY s.sha ORDER BY count(*) DESC, s.sha`, p.ProjectID, id)
	if err != nil {
		return nil, internalError("release suspects", err)
	}
	commits, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ReleaseSuspectCommit, error) {
		var c ReleaseSuspectCommit
		err := r.Scan(&c.SHA, &c.IssueCount, &c.IssueIDs)
		return c, err
	})
	if err != nil {
		return nil, internalError("release suspects", err)
	}
	out := &releaseSuspectsOutput{}
	out.Body.Commits = commits
	if out.Body.Commits == nil {
		out.Body.Commits = []ReleaseSuspectCommit{}
	}
	return out, nil
}
