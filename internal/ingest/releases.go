package ingest

import (
	"context"
	"net/http"
	"reflect"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/server"
)

// Releases (ADR 0026). A release exists as soon as data names it: every
// batch the edge stores reports its (app, environment, release) to the
// ReleaseRegistry, off the request path and throttled like environments.
// CI adds what the data cannot carry with POST /v1/releases (commits, a URL,
// exact deploy times) and asks GET /v1/releases/latest where its commit
// range starts. POST /v1/deploys keeps its shape and also records the
// release and its first deploy.

// ReleaseRegistry records the releases data names; *releases.Registry
// satisfies it. Seen must not block on storage.
type ReleaseRegistry interface {
	Seen(projectID uuid.UUID, sightings []releases.Sighting)
}

// ReleaseStore stores the releases CI reports; *releases.Store satisfies it.
type ReleaseStore interface {
	Record(ctx context.Context, projectID uuid.UUID, in releases.Input) (releases.Recorded, error)
	Latest(ctx context.Context, projectID, appID uuid.UUID, environment string) (releases.Head, bool, error)
}

// WithReleases makes the edge record the releases of the data it stores
// (reg) and serve POST /v1/releases and GET /v1/releases/latest (store).
// Either may be nil: without reg releases are not found in the data,
// without store the two routes answer 503.
func (e *Edge) WithReleases(reg ReleaseRegistry, store ReleaseStore) *Edge {
	e.releases, e.releaseStore = reg, store
	return e
}

// sawReleases reports the distinct (app, environment, release) of rows to
// the registry.
func sawReleases[T any](e *Edge, projectID uuid.UUID, rows []T, sighting func(T) releases.Sighting) {
	if e.releases == nil || len(rows) == 0 {
		return
	}
	type key struct {
		app          uuid.UUID
		env, version string
	}
	seen := map[key]int{}
	var out []releases.Sighting
	for _, r := range rows {
		s := sighting(r)
		if s.Version == "" {
			continue
		}
		k := key{s.AppID, s.Environment, s.Version}
		if i, ok := seen[k]; ok {
			if out[i].Commit == "" {
				out[i].Commit = s.Commit
			}
			continue
		}
		seen[k] = len(out)
		out = append(out, s)
	}
	if len(out) > 0 {
		e.releases.Seen(projectID, out)
	}
}

func requestSighting(r pipeline.RequestRow) releases.Sighting {
	return releases.Sighting{AppID: r.AppID, Environment: r.Environment, Version: r.Release, Commit: r.Commit}
}

func logSighting(r pipeline.LogRow) releases.Sighting {
	return releases.Sighting{AppID: r.AppID, Environment: r.Environment, Version: r.Release, Commit: r.Commit}
}

func spanSighting(r pipeline.SpanRow) releases.Sighting {
	return releases.Sighting{AppID: r.AppID, Environment: r.Environment, Version: r.Release, Commit: r.Commit}
}

func deploySighting(r pipeline.DeployRow) releases.Sighting {
	return releases.Sighting{AppID: r.AppID, Environment: r.Environment, Version: r.Release, Commit: r.Commit,
		DeployedAt: r.DeployedAt, Source: releases.SourceDeploy}
}

// ReleaseFile is one file a commit touched.
type ReleaseFile struct {
	Path   string `json:"path" maxLength:"1024" doc:"Path in the repository." example:"app/payments.py"`
	Change string `json:"change,omitempty" enum:"A,M,D,R" doc:"A added, M modified (the default), D deleted, R renamed."`
}

// ReleaseCommit is one commit of a release.
type ReleaseCommit struct {
	SHA         string        `json:"sha" minLength:"4" maxLength:"64" doc:"Commit id." example:"9f3a1b2c4d5e6f708192a3b4c5d6e7f809a1b2c3"`
	Repository  string        `json:"repository,omitempty" doc:"Repository the commit belongs to, e.g. acme/shop."`
	Message     string        `json:"message,omitempty" doc:"Commit message; cut to 4096 bytes."`
	AuthorName  string        `json:"author_name,omitempty"`
	AuthorEmail string        `json:"author_email,omitempty"`
	CommittedAt *time.Time    `json:"committed_at,omitempty" doc:"RFC 3339."`
	Files       []ReleaseFile `json:"files,omitempty" maxItems:"500" doc:"Files the commit touched; at most 500."`
}

// ReleaseReport is the body of POST /v1/releases.
type ReleaseReport struct {
	_ struct{} `json:"-" additionalProperties:"true"`

	ProjectSlug    string          `json:"project_slug,omitempty" doc:"Optional; must match the API key's project"`
	AppID          string          `json:"app_id,omitempty" doc:"The app: its name (an unknown name creates the app when the key may create apps), slug or UUID. Omitted or empty: a project-wide release." example:"storefront"`
	Version        string          `json:"version" minLength:"1" maxLength:"128" doc:"The release, as the SDKs send it in release." example:"v1.4.0"`
	Environment    string          `json:"environment,omitempty" maxLength:"64" doc:"Where it was deployed. When set, a deploy is recorded there (as POST /v1/deploys does) at deployed_at."`
	Commit         string          `json:"commit,omitempty" maxLength:"64" doc:"Head commit; defaults to the first of commits."`
	PreviousCommit string          `json:"previous_commit,omitempty" maxLength:"64" doc:"Head commit of the release before, where the commit range starts."`
	URL            string          `json:"url,omitempty" maxLength:"2048" doc:"Link to the release or CI run."`
	DeployedAt     *time.Time      `json:"deployed_at,omitempty" doc:"When it was deployed (RFC 3339); defaults to now."`
	Commits        []ReleaseCommit `json:"commits,omitempty" maxItems:"1000" doc:"Commits of the release, head first; at most 1000 per call (send more in further calls)."`
}

// ReleaseRecorded is the answer of POST /v1/releases.
type ReleaseRecorded struct {
	ID          string `json:"id" format:"uuid" doc:"The release's id."`
	Version     string `json:"version"`
	Commit      string `json:"commit" doc:"Head commit stored; empty when unknown."`
	CommitCount int    `json:"commit_count" doc:"Commits the release has now."`
	Created     bool   `json:"created" doc:"True when this call created the release; false when data or an earlier call already had."`
}

// LatestRelease is the answer of GET /v1/releases/latest.
type LatestRelease struct {
	ID        string    `json:"id" format:"uuid"`
	Version   string    `json:"version"`
	Commit    string    `json:"commit" doc:"Head commit: where the next release's commit range starts."`
	FirstSeen time.Time `json:"first_seen"`
}

func (e *Edge) handleRelease(w http.ResponseWriter, r *http.Request) {
	const signal = "releases"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	if e.releaseStore == nil {
		e.fail(w, signal, errUnavailable("Release store unavailable, retry later"))
		return
	}
	var body ReleaseReport
	if _, aerr := e.decodeJSON(w, r, &body); aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	in := releases.Input{
		Version: body.Version, Environment: body.Environment, Commit: body.Commit,
		PreviousCommit: body.PreviousCommit, URL: body.URL,
	}
	now := e.now()
	if body.DeployedAt != nil {
		if !validTimestamp(*body.DeployedAt, now) {
			e.fail(w, signal, errValidation("deployed_at is out of range"))
			return
		}
		in.DeployedAt = body.DeployedAt.UTC()
	}
	for _, c := range body.Commits {
		files := make([]releases.File, len(c.Files))
		for i, f := range c.Files {
			files[i] = releases.File{Path: f.Path, Change: f.Change}
		}
		in.Commits = append(in.Commits, releases.Commit{
			SHA: c.SHA, Repository: c.Repository, Message: c.Message, AuthorName: c.AuthorName,
			AuthorEmail: c.AuthorEmail, CommittedAt: c.CommittedAt, Files: files,
		})
	}
	if err := releases.Validate(&in); err != nil {
		e.fail(w, signal, errValidation("%s", strings.TrimPrefix(err.Error(), releases.ErrInvalid.Error()+": ")))
		return
	}
	env := strings.TrimSpace(body.Environment)
	if env != "" {
		env = environment(env)
		in.Environment = env
	}
	appID, aerr := e.releaseApp(r.Context(), signal, p, body.ProjectSlug, body.AppID, env)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	in.AppID = appID
	rec, err := e.releaseStore.Record(r.Context(), p.ProjectID, in)
	if err != nil {
		e.logger.Error("store release", "error", err)
		e.fail(w, signal, errUnavailable("Could not store the release, retry later"))
		return
	}
	// A release reported for an environment is a deploy there too: the
	// deploy marker on charts and the deploy comparison read api_deploys.
	if env != "" {
		at := in.DeployedAt
		if at.IsZero() {
			at = now.UTC()
		}
		row := pipeline.DeployRow{
			ProjectID: p.ProjectID, AppID: appID, Environment: env, Release: in.Version,
			Commit: in.Commit, URL: short(in.URL), DeployedAt: at,
		}
		if err := e.sink.SubmitDeploys(r.Context(), []pipeline.DeployRow{row}); err != nil {
			e.fail(w, signal, e.submitError(err))
			return
		}
	}
	e.records.WithLabelValues(signal, "accepted").Inc()
	e.batches.WithLabelValues(signal, "200").Inc()
	writeJSON(w, http.StatusOK, ReleaseRecorded{
		ID: rec.ID.String(), Version: rec.Version, Commit: rec.Commit, CommitCount: rec.CommitCount, Created: rec.Created,
	})
}

func (e *Edge) handleLatestRelease(w http.ResponseWriter, r *http.Request) {
	const signal = "releases_latest"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	if e.releaseStore == nil {
		e.fail(w, signal, errUnavailable("Release store unavailable, retry later"))
		return
	}
	q := r.URL.Query()
	env := strings.TrimSpace(q.Get("environment"))
	if env != "" {
		env = environment(env)
	}
	appID, aerr := e.releaseApp(r.Context(), signal, p, q.Get("project_slug"), q.Get("app_id"), env)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	head, ok, err := e.releaseStore.Latest(r.Context(), p.ProjectID, appID, env)
	if err != nil {
		e.logger.Error("latest release", "error", err)
		e.fail(w, signal, errUnavailable("Release store unavailable, retry later"))
		return
	}
	if !ok {
		e.fail(w, signal, &apiError{status: http.StatusNotFound, Code: "not_found", Detail: "No release of this app has a known head commit yet"})
		return
	}
	e.batches.WithLabelValues(signal, "200").Inc()
	writeJSON(w, http.StatusOK, LatestRelease{ID: head.ID.String(), Version: head.Version, Commit: head.Commit, FirstSeen: head.FirstSeen.UTC()})
}

// releaseApp resolves the app a release call names the way /v1/deploys
// does: an empty app_id is project-wide, an unknown name creates the app
// when the key may, and a key pinned to environments may only name one of
// them. A call without an environment is not a deploy anywhere, so the pin
// does not apply to it.
func (e *Edge) releaseApp(ctx context.Context, signal string, p apikeys.Principal, slug, ident, env string) (uuid.UUID, *apiError) {
	checkEnv := env
	if checkEnv == "" && len(p.Environments) > 0 {
		checkEnv = p.Environments[0]
	}
	if checkEnv == "" {
		checkEnv = defaultEnvironment
	}
	batch, aerr := e.resolveBatch(ctx, signal, p, []string{slug}, []string{ident}, []string{checkEnv}, true, tally{})
	if aerr != nil {
		return uuid.Nil, aerr
	}
	return batch.id(ident), nil
}

func addReleaseOperations(oapi *huma.OpenAPI, errBody *huma.Schema) {
	reg := oapi.Components.Schemas
	body := reg.Schema(reflect.TypeFor[ReleaseReport](), true, "")
	recorded := reg.Schema(reflect.TypeFor[ReleaseRecorded](), true, "")
	latest := reg.Schema(reflect.TypeFor[LatestRelease](), true, "")
	jsonOf := func(s *huma.Schema) map[string]*huma.MediaType {
		return map[string]*huma.MediaType{"application/json": {Schema: s}}
	}
	errResp := func(desc string) *huma.Response { return &huma.Response{Description: desc, Content: jsonOf(errBody)} }
	common := map[string]*huma.Response{
		"401": errResp("Missing or invalid API key"),
		"403": errResp("API key lacks the ingest scope, may not create the app it names, is limited to other apps, or is pinned to other environments (environment_not_allowed)"),
		"409": errResp("The app was deleted less than 30 days ago; restore it from Apps"),
		"422": errResp("Invalid payload or an app limit reached"),
		"503": errResp("Temporarily unavailable; retry after Retry-After"),
	}
	with := func(extra map[string]*huma.Response) map[string]*huma.Response {
		out := map[string]*huma.Response{}
		for k, v := range common {
			out[k] = v
		}
		for k, v := range extra {
			out[k] = v
		}
		return out
	}
	oapi.AddOperation(&huma.Operation{
		OperationID: "ingest-release",
		Method:      http.MethodPost,
		Path:        "/v1/releases",
		Summary:     "Report a release from CI",
		Description: "Creates the release of the app (or adds to the one data already created), stores its commits (head first, at most " +
			"1000 per call and 500 files per commit; a commit sent again replaces its details), its head and previous commit and URL. " +
			"With an environment it also records a deploy there at deployed_at (default now), exactly as POST /v1/deploys does. " +
			"No SDK needs this call: a release exists as soon as data names it.",
		Tags:        []string{server.TagIngest},
		Security:    []map[string][]string{{SchemeIngestKey: {}}},
		RequestBody: &huma.RequestBody{Required: true, Content: jsonOf(body)},
		Responses:   with(map[string]*huma.Response{"200": {Description: "Stored", Content: jsonOf(recorded)}, "413": errResp("Body too large")}),
	})
	oapi.AddOperation(&huma.Operation{
		OperationID: "ingest-latest-release",
		Method:      http.MethodGet,
		Path:        "/v1/releases/latest",
		Summary:     "The newest release with a known head commit",
		Description: "The app's newest release (in the project's release ordering) whose head commit is known, so CI knows where the " +
			"next release's commit range starts. environment keeps the releases seen or deployed there. 404 when there is none.",
		Tags:     []string{server.TagIngest},
		Security: []map[string][]string{{SchemeIngestKey: {}}},
		Parameters: []*huma.Param{
			{Name: "app_id", In: "query", Description: "The app: name, slug or UUID; omitted for project-wide releases.", Schema: &huma.Schema{Type: "string"}},
			{Name: "environment", In: "query", Description: "Only releases seen or deployed in this environment.", Schema: &huma.Schema{Type: "string", MaxLength: ptr(64)}},
		},
		Responses: with(map[string]*huma.Response{
			"200": {Description: "The newest release", Content: jsonOf(latest)},
			"404": errResp("No release of the app has a known head commit"),
		}),
	})
}

func ptr[T any](v T) *T { return &v }
