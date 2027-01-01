package query

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/analytics/endpointdiff"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/releases"
)

// Releases (ADR 0026): a release is a version of one app, found in the data.
// The Postgres rows (releases, release_environments, release_commits) say
// what the release is, where it runs and how far it is adopted; health is
// read from the ClickHouse release rollup (api_releases_1m) and compared
// with the previous release in the project's release ordering over the
// same length of traffic.

// WithReleases enables the release operations; without it they answer 503.
func (s *Service) WithReleases(pool db.DBTX) *Service {
	s.releases = pool
	return s
}

func (s *Service) releaseStore() (*db.Queries, error) {
	if s.releases == nil {
		return nil, huma.Error503ServiceUnavailable("releases unavailable")
	}
	return db.New(s.releases), nil
}

// releaseRanges are the ranges of the release reads and the series bucket of
// each.
var releaseRanges = map[string]struct {
	span, bucket time.Duration
}{
	"1h":  {time.Hour, time.Minute},
	"6h":  {6 * time.Hour, 5 * time.Minute},
	"24h": {24 * time.Hour, 15 * time.Minute},
	"7d":  {7 * 24 * time.Hour, time.Hour},
	"30d": {30 * 24 * time.Hour, 6 * time.Hour},
}

const (
	maxReleasePage   = 100
	maxCommitPage    = 500
	maxReleaseDeploy = 100
)

func registerReleases(api huma.API, s *Service) {
	op := func(id, path, summary, desc string) huma.Operation {
		return huma.Operation{
			OperationID: id, Method: http.MethodGet, Path: path, Summary: summary,
			Description: desc + readAccess, Tags: []string{"Dashboard"}, Security: security,
		}
	}
	huma.Register(api, op("list-releases", "/api/v1/releases", "Releases with their stage per environment and health in the range",
		"The project's releases, newest first (sort=first_seen) or highest version first (sort=version: semantic versions in "+
			"version order, other versions where first seen puts them), with their stage, adoption and health in every environment and "+
			"their requests, error-free rate and 4xx and 5xx rates over the range (in environment when set). app, environment, q (part of "+
			"the version) and stage narrow the list; cursor pages through it."), s.listReleases)
	huma.Register(api, op("get-release", "/api/v1/releases/{id}", "One release: per-environment stage and health, metrics against the previous release",
		"The release, its stage, adoption and health in every environment, and for one environment (environment, else the one that "+
			"saw it last) its requests, error-free rate, 4xx and 5xx rates, p95, consumers and new Issues over the last range of its "+
			"traffic there, next to the same for the previous release of the app in that environment (in the project's release "+
			"ordering) over the last range of that release's traffic. An unknown id, or another project's, answers 404."), s.getRelease)
	huma.Register(api, op("get-release-series", "/api/v1/releases/{id}/series", "A release's requests, 4xx, 5xx, p95 and share of traffic per bucket",
		"Per bucket of the range ending now (1 minute for 1h, 5 for 6h, 15 for 24h, 1 hour for 7d, 6 hours for 30d), zero-filled: "+
			"the release's requests, 4xx, 5xx and p95 in the environment and its share of the app's requests there."), s.releaseSeries)
	huma.Register(api, op("get-release-endpoints", "/api/v1/releases/{id}/endpoints", "Per-endpoint comparison of a release with the previous one",
		"Per endpoint, requests, 4xx, 5xx, error rate and p95 of the previous release (before) and this release (after), each over the "+
			"last range of its traffic in the environment: compared endpoints by biggest regression first, then endpoints only this "+
			"release served (new), then endpoints only the previous one served (gone). Without a previous release every endpoint is new."), s.releaseEndpoints)
	huma.Register(api, op("get-release-health", "/api/v1/releases/{id}/health", "The bad-release check's verdict on a release in one environment",
		"The latest verdict of the bad-release check in the environment (environment, else the one that saw the release last): "+
			"faulty, watch, healthy or unknown, the signals behind it, the comparison with the previous release over the same number of "+
			"requests, and the Incident it opened. Before the first check the verdict is unknown and evidence null. An unknown id, or "+
			"another project's, answers 404."), s.releaseHealth)
	huma.Register(api, op("list-release-deploys", "/api/v1/releases/{id}/deploys", "The deploys of a release",
		"The deploys that named the release (POST /v1/deploys, POST /v1/releases with an environment, CI), newest first, at most 100. "+
			"Each id opens GET /api/v1/deploys/{id}."), s.releaseDeploys)
	huma.Register(api, op("list-release-commits", "/api/v1/releases/{id}/commits", "The commits of a release",
		"The commits CI sent for the release, in the order sent (head first), with the files each touched; cursor pages through them."), s.releaseCommits)
}

// ReleaseEnvironment is a release's life in one environment.
type ReleaseEnvironment struct {
	Name          string     `json:"name" doc:"Environment name."`
	FirstSeen     time.Time  `json:"first_seen" doc:"When data (or a deploy) first named the release there."`
	LastSeen      time.Time  `json:"last_seen" doc:"When data last named it there, to the minute."`
	FirstDeployAt *time.Time `json:"first_deploy_at" required:"true" nullable:"true" doc:"The first deploy of it there; null when no deploy was reported."`
	Stage         string     `json:"stage" enum:"low_adoption,adopted,replaced" doc:"adopted: serves at least half of the app's requests there over the last 15 minutes, or runs on most live instances; replaced: was adopted and now serves under 5%; low_adoption: otherwise."`
	Adoption      float64    `json:"adoption" minimum:"0" maximum:"1" doc:"Its share of the app's requests there over the last 15 minutes, when last staged."`
	AdoptedAt     *time.Time `json:"adopted_at" required:"true" nullable:"true" doc:"When it was first adopted there."`
	ReplacedAt    *time.Time `json:"replaced_at" required:"true" nullable:"true" doc:"When it was replaced there; null unless replaced."`
	Health        string     `json:"health" enum:"unknown,healthy,watch,faulty" doc:"The bad-release check's verdict; unknown until it ran."`
	CheckedAt     *time.Time `json:"checked_at" required:"true" nullable:"true" doc:"When the bad-release check last ran."`
	IncidentID    *string    `json:"incident_id" required:"true" nullable:"true" format:"uuid" doc:"The Incident the check opened for it."`
}

// ReleaseRates are a release's request health over a window.
type ReleaseRates struct {
	Requests        uint64  `json:"requests" doc:"Requests served."`
	ErrorFreeRate   float64 `json:"error_free_rate" minimum:"0" maximum:"1" doc:"Share of requests answered below 500 without an exception; 0 without requests."`
	ClientErrorRate float64 `json:"client_error_rate" minimum:"0" maximum:"1" doc:"Share answered 4xx."`
	ServerErrorRate float64 `json:"server_error_rate" minimum:"0" maximum:"1" doc:"Share answered 5xx."`
}

// ReleaseSummary is a release in the list.
type ReleaseSummary struct {
	ID             string               `json:"id" format:"uuid"`
	AppID          *string              `json:"app_id" required:"true" nullable:"true" format:"uuid" doc:"The app; null for a project-wide release (a deploy without app)."`
	Version        string               `json:"version" doc:"As the data names it; may be a commit sha."`
	Semver         bool                 `json:"semver" doc:"The version parses as semantic versioning."`
	Commit         string               `json:"commit" doc:"Head commit; empty when unknown."`
	PreviousCommit string               `json:"previous_commit" doc:"Head commit of the release before, as CI reported it."`
	CommitCount    int                  `json:"commit_count" doc:"Commits CI sent for it."`
	URL            string               `json:"url" doc:"Link to the release or CI run; empty when none."`
	Source         string               `json:"source" enum:"sdk,deploy,api" doc:"How it was first found: data (sdk), POST /v1/deploys (deploy) or POST /v1/releases (api)."`
	FirstSeen      time.Time            `json:"first_seen"`
	LastSeen       time.Time            `json:"last_seen"`
	Environments   []ReleaseEnvironment `json:"environments" doc:"Every environment it was seen or deployed in, by name."`
}

// ReleaseListMetrics are what a row of the list shows: the rates and p95 over
// the list's range, the release's new Issues and its deploys. The list reads
// them for the whole page in three batched queries, so a page of releases
// costs the same few reads however long it is.
type ReleaseListMetrics struct {
	ReleaseRates
	P95Ms       float64 `json:"p95_ms" doc:"p95 latency over the range; 0 without requests."`
	NewIssues   int     `json:"new_issues" doc:"Issues first seen in this release (their first_release), in environment when set (else in any)."`
	DeployCount int     `json:"deploy_count" doc:"Deploys of the release (POST /v1/deploys), in environment when set (else in any); not limited to the range."`
}

// ReleaseListItem is a release with its health over the list's range.
type ReleaseListItem struct {
	ReleaseSummary
	Metrics ReleaseListMetrics `json:"metrics" doc:"Over the range, in environment when set (else every environment)."`
}

type listReleasesInput struct {
	ProjectInput
	App         string `query:"app" format:"uuid" doc:"Only this app's releases."`
	Environment string `query:"environment" maxLength:"64" doc:"Only releases seen or deployed in this environment; the metrics cover only it."`
	Q           string `query:"q" maxLength:"128" doc:"Only versions containing this text, any case."`
	Stage       string `query:"stage" enum:"low_adoption,adopted,replaced" doc:"Only releases in this stage (in environment when set, else in any)."`
	Sort        string `query:"sort" enum:"first_seen,version" default:"first_seen" doc:"first_seen: newest first. version: highest version first."`
	Range       string `query:"range" enum:"1h,6h,24h,7d,30d" default:"24h" doc:"The range of the metrics, ending now."`
	Cursor      string `query:"cursor" maxLength:"64" doc:"next_cursor of the previous page."`
	Limit       int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
}

type listReleasesOutput struct {
	Body struct {
		Releases   []ReleaseListItem `json:"releases"`
		NextCursor string            `json:"next_cursor" doc:"Pass as cursor for the next page; empty on the last page."`
	}
}

func releaseUUID(id string) (uuid.UUID, error) {
	u, err := uuid.Parse(id)
	if err != nil {
		return uuid.Nil, huma.Error404NotFound("release not found")
	}
	return u, nil
}

func releaseIDPtr(u *uuid.UUID) *string {
	if u == nil {
		return nil
	}
	s := u.String()
	return &s
}

// releaseRow is what the list and detail read of a release.
type releaseRow struct {
	ID                                  uuid.UUID
	AppID                               *uuid.UUID
	Version                             string
	Major, Minor, Patch                 *int64
	Prerelease, Build                   string
	Commit, PreviousCommit, URL, Source string
	CommitCount                         int32
	FirstSeen, LastSeen                 time.Time
}

func (r releaseRow) summary(envs []ReleaseEnvironment) ReleaseSummary {
	if envs == nil {
		envs = []ReleaseEnvironment{}
	}
	return ReleaseSummary{
		ID: r.ID.String(), AppID: releaseIDPtr(r.AppID), Version: r.Version, Semver: r.Major != nil,
		Commit: r.Commit, PreviousCommit: r.PreviousCommit, CommitCount: int(r.CommitCount), URL: r.URL, Source: r.Source,
		FirstSeen: r.FirstSeen.UTC(), LastSeen: r.LastSeen.UTC(), Environments: envs,
	}
}

func (r releaseRow) entry() releases.Entry {
	e := releases.Entry{ID: r.ID, Version: r.Version, FirstSeen: r.FirstSeen}
	e.Semver, e.Parsed = releases.FromColumns(r.Major, r.Minor, r.Patch, r.Prerelease, r.Build)
	return e
}

func utcTime(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}

// releaseEnvironments reads the environments of the releases ids, by
// release.
func releaseEnvironments(ctx context.Context, q *db.Queries, ids []uuid.UUID) (map[uuid.UUID][]ReleaseEnvironment, error) {
	rows, err := q.ListReleaseEnvironments(ctx, ids)
	if err != nil {
		return nil, internalError("release environments", err)
	}
	out := map[uuid.UUID][]ReleaseEnvironment{}
	for _, r := range rows {
		out[r.ReleaseID] = append(out[r.ReleaseID], ReleaseEnvironment{
			Name: r.Environment, FirstSeen: r.FirstSeen.UTC(), LastSeen: r.LastSeen.UTC(), FirstDeployAt: utcTime(r.FirstDeployAt),
			Stage: r.Stage, Adoption: r.Adoption, AdoptedAt: utcTime(r.AdoptedAt), ReplacedAt: utcTime(r.ReplacedAt),
			Health: r.Health, CheckedAt: utcTime(r.CheckedAt), IncidentID: releaseIDPtr(r.IncidentID),
		})
	}
	return out, nil
}

// releaseCursor pages the release list: the id of the last release of the
// previous page in the requested order.
func encodeReleaseCursor(id uuid.UUID) string {
	return base64.RawURLEncoding.EncodeToString(id[:])
}

func decodeReleaseCursor(s string) (uuid.UUID, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return uuid.Nil, err
	}
	return uuid.FromBytes(raw)
}

func (s *Service) listReleases(ctx context.Context, in *listReleasesInput) (*listReleasesOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	q, err := s.releaseStore()
	if err != nil {
		return nil, err
	}
	span, ok := releaseRanges[cmp.Or(in.Range, "24h")]
	if !ok {
		return nil, huma.Error422UnprocessableEntity("range must be one of 1h, 6h, 24h, 7d, 30d")
	}
	arg := db.ListProjectReleasesParams{ProjectID: p.ProjectID, Q: strings.TrimSpace(in.Q), Environment: in.Environment, Stage: in.Stage}
	if in.App != "" {
		app, err := uuid.Parse(in.App)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("app must be a UUID")
		}
		arg.AppID = &app
	}
	rows, err := q.ListProjectReleases(ctx, arg)
	if err != nil {
		return nil, internalError("list releases", err)
	}
	list := make([]releaseRow, len(rows))
	es := make([]releases.Entry, len(rows))
	byID := make(map[uuid.UUID]releaseRow, len(rows))
	for i, r := range rows {
		list[i] = releaseRow{r.ID, r.AppID, r.Version, r.SemverMajor, r.SemverMinor, r.SemverPatch, r.SemverPrerelease, r.SemverBuild,
			r.Commit, r.PreviousCommit, r.Url, r.Source, r.CommitCount, r.FirstSeen, r.LastSeen}
		es[i] = list[i].entry()
		byID[r.ID] = list[i]
	}
	ordering := releases.OrderingTime
	if in.Sort == "version" {
		ordering = releases.OrderingSemver
	}
	releases.Sort(es, ordering)
	slices.Reverse(es) // newest or highest first
	start := 0
	if in.Cursor != "" {
		after, err := decodeReleaseCursor(in.Cursor)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("invalid cursor; pass next_cursor of the previous page")
		}
		i := slices.IndexFunc(es, func(e releases.Entry) bool { return e.ID == after })
		if i < 0 {
			return nil, huma.Error422UnprocessableEntity("the cursor's release is gone; start from the first page")
		}
		start = i + 1
	}
	limit := in.Limit
	if limit <= 0 || limit > maxReleasePage {
		limit = 50
	}
	end := min(start+limit, len(es))
	out := &listReleasesOutput{}
	out.Body.Releases = []ReleaseListItem{}
	if start >= len(es) {
		return out, nil
	}
	page := es[start:end]
	if end < len(es) {
		out.Body.NextCursor = encodeReleaseCursor(page[len(page)-1].ID)
	}
	ids := make([]uuid.UUID, len(page))
	for i, e := range page {
		ids[i] = e.ID
	}
	envs, err := releaseEnvironments(ctx, q, ids)
	if err != nil {
		return nil, err
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	now := s.now().UTC()
	metrics, err := s.releaseListRates(qctx, p.ProjectID, in.Environment, page, now.Truncate(time.Minute).Add(time.Minute-span.span))
	if err != nil {
		return nil, err
	}
	issues, err := s.releaseListNewIssues(qctx, p.ProjectID, in.Environment, ids)
	if err != nil {
		return nil, err
	}
	deploys, err := s.releaseListDeploys(qctx, p.ProjectID, in.Environment, page)
	if err != nil {
		return nil, err
	}
	for _, e := range page {
		r := byID[e.ID]
		app := uuid.Nil
		if r.AppID != nil {
			app = *r.AppID
		}
		k := releaseKey{app, r.Version}
		m := metrics[k]
		m.NewIssues = issues[e.ID]
		m.DeployCount = deploys[k]
		out.Body.Releases = append(out.Body.Releases, ReleaseListItem{ReleaseSummary: r.summary(envs[e.ID]), Metrics: m})
	}
	return out, nil
}

type releaseKey struct {
	app     uuid.UUID
	version string
}

// releaseListRates reads the rates and p95 of the page's releases from the
// release rollup since from, in one query. A project-wide release (no app)
// counts the release name across every app: the second half of the UNION
// merges every app's latency digest, which Go could not do from per-app p95s.
func (s *Service) releaseListRates(ctx context.Context, project uuid.UUID, env string, page []releases.Entry, from time.Time) (map[releaseKey]ReleaseListMetrics, error) {
	versions := make([]string, 0, len(page))
	for _, e := range page {
		versions = append(versions, e.Version)
	}
	where, args := tenantFilter(project, env)
	sel := `sum(requests), sum(client_errors), sum(server_errors), uniqMerge(exception_requests_non_5xx), ` + quantiles + `
		FROM api_releases_1m WHERE ` + where + ` AND release IN ? AND bucket >= ?`
	args = append(args, versions, from)
	rows, err := s.ch.Query(ctx, `
		SELECT 0 AS whole, app_id, release, `+sel+` GROUP BY app_id, release
		UNION ALL
		SELECT 1 AS whole, toUUID('00000000-0000-0000-0000-000000000000'), release, `+sel+` GROUP BY release`,
		append(args, args...)...)
	if err != nil {
		return nil, internalError("release rates", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[releaseKey]ReleaseListMetrics{}
	for rows.Next() {
		var (
			whole              uint8
			k                  releaseKey
			req, cli, srv, exc uint64
			q                  []float32
		)
		if err := rows.Scan(&whole, &k.app, &k.version, &req, &cli, &srv, &exc, &q); err != nil {
			return nil, internalError("release rates", err)
		}
		// An app's row keys that app's release; the whole row keys the
		// project-wide release of the name (app uuid.Nil). Data without an
		// app is never an app's release, so its per-app row is dropped.
		if (whole == 1) != (k.app == uuid.Nil) {
			continue
		}
		m := ReleaseListMetrics{ReleaseRates: ratesOf(req, cli, srv, exc)}
		if req > 0 {
			m.P95Ms = quantile(q, 3)
		}
		out[k] = m
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("release rates", err)
	}
	return out, nil
}

// releaseListNewIssues counts each listed release's new Issues (first seen in
// it, as releaseMetrics counts them) in one Postgres query: an app's release
// counts that app's Issues, a project-wide release every app's.
func (s *Service) releaseListNewIssues(ctx context.Context, project uuid.UUID, env string, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	rows, err := s.releases.Query(ctx, `
		SELECT r.id, count(i.id) FROM releases r
		LEFT JOIN issues i ON i.project_id = r.project_id AND i.first_release = r.version
		  AND (r.app_id IS NULL OR i.app_id = r.app_id)
		  AND ($3 = '' OR EXISTS (SELECT 1 FROM issue_environment_counts c WHERE c.issue_id = i.id AND c.environment = $3))
		WHERE r.project_id = $1 AND r.id = ANY($2)
		GROUP BY r.id`, project, ids, env)
	if err != nil {
		return nil, internalError("release new issues", err)
	}
	defer rows.Close()
	out := make(map[uuid.UUID]int, len(ids))
	for rows.Next() {
		var (
			id uuid.UUID
			n  int64
		)
		if err := rows.Scan(&id, &n); err != nil {
			return nil, internalError("release new issues", err)
		}
		out[id] = int(n)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("release new issues", err)
	}
	return out, nil
}

// releaseListDeploys counts each listed release's deploys in one ClickHouse
// query. A deploy is what GET /api/v1/releases/{id}/deploys lists as one: the
// distinct (environment, commit, url, deployed_at) of the app's release, so a
// retried POST counts once. A project-wide release's deploys are the ones
// sent without an app (app_id uuid.Nil), exactly as that read keys them.
func (s *Service) releaseListDeploys(ctx context.Context, project uuid.UUID, env string, page []releases.Entry) (map[releaseKey]int, error) {
	versions := make([]string, 0, len(page))
	for _, e := range page {
		versions = append(versions, e.Version)
	}
	where, args := tenantFilter(project, env)
	rows, err := s.ch.Query(ctx, `
		SELECT app_id, release, uniqExact(environment, commit, url, deployed_at)
		FROM api_deploys WHERE `+where+` AND release IN ?
		GROUP BY app_id, release`, append(args, versions)...)
	if err != nil {
		return nil, internalError("release deploys", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[releaseKey]int{}
	for rows.Next() {
		var (
			k releaseKey
			n uint64
		)
		if err := rows.Scan(&k.app, &k.version, &n); err != nil {
			return nil, internalError("release deploys", err)
		}
		out[k] = int(n)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("release deploys", err)
	}
	return out, nil
}

// ratesOf builds the rates of requests of which cli were 4xx, srv 5xx and
// exc answered below 500 with an exception.
func ratesOf(req, cli, srv, exc uint64) ReleaseRates {
	r := ReleaseRates{Requests: req}
	if req == 0 {
		return r
	}
	n := float64(req)
	r.ClientErrorRate = float64(cli) / n
	r.ServerErrorRate = float64(srv) / n
	r.ErrorFreeRate = math.Max(0, math.Min(1, (n-float64(srv)-float64(exc))/n))
	return r
}

// ------------------------------------------------------------- detail

// releaseInput names one release of the caller's project.
type releaseInput struct {
	ProjectInput
	ID          string `path:"id" format:"uuid" doc:"Release id."`
	Environment string `query:"environment" maxLength:"64" doc:"The environment to read; empty: the one that saw the release last."`
	Range       string `query:"range" enum:"1h,6h,24h,7d,30d" default:"24h" doc:"How much traffic to read: the last range of each release's traffic in the environment (for series: the range ending now)."`
}

// ReleaseMetrics are a release's health over a window of its traffic.
type ReleaseMetrics struct {
	ReleaseRates
	P95Ms      float64 `json:"p95_ms" doc:"p95 latency; 0 without requests."`
	Consumers  uint64  `json:"consumers" doc:"Distinct consumers; Anonymous traffic counts as one."`
	Exceptions uint64  `json:"exceptions" doc:"Exceptions raised while serving requests."`
	NewIssues  int     `json:"new_issues" doc:"Issues of the app first seen in this release (its first_release) that occurred in the environment; GET /api/v1/releases/{id}/issues?kind=new lists them."`
}

// ReleaseWindow is a release with the window its metrics cover.
type ReleaseWindow struct {
	From    time.Time      `json:"from" doc:"Start of the window (inclusive)."`
	To      time.Time      `json:"to" doc:"End of the window (exclusive): the end of the minute the release was last seen in the environment, at most now."`
	Metrics ReleaseMetrics `json:"metrics"`
}

// PreviousRelease is the release before, with its metrics.
type PreviousRelease struct {
	ID      string `json:"id" format:"uuid"`
	Version string `json:"version"`
	ReleaseWindow
}

type releaseDetailOutput struct {
	Body struct {
		Release     ReleaseSummary   `json:"release"`
		Ordering    string           `json:"ordering" enum:"time,semver" doc:"The project's release ordering, which decided previous."`
		Environment string           `json:"environment" doc:"The environment the metrics cover; empty when the release was seen in none."`
		Range       string           `json:"range"`
		Current     *ReleaseWindow   `json:"current" required:"true" doc:"This release over the last range of its traffic in the environment; null without an environment."`
		Previous    *PreviousRelease `json:"previous" required:"true" doc:"The previous release of the app in the environment; null when there is none."`
	}
}

// releaseCtx is one release and what its reads need.
type releaseCtx struct {
	row      releaseRow
	envs     []ReleaseEnvironment
	env      *ReleaseEnvironment // the environment read; nil when none
	ordering string
	span     time.Duration
	bucket   time.Duration
	project  uuid.UUID
}

// loadRelease reads the release in.ID of the caller's project, as a 404 when
// it is not one of the project's, and picks the environment to read.
func (s *Service) loadRelease(ctx context.Context, in *releaseInput) (*releaseCtx, *db.Queries, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, nil, err
	}
	q, err := s.releaseStore()
	if err != nil {
		return nil, nil, err
	}
	id, err := releaseUUID(in.ID)
	if err != nil {
		return nil, nil, err
	}
	rg, ok := releaseRanges[cmp.Or(in.Range, "24h")]
	if !ok {
		return nil, nil, huma.Error422UnprocessableEntity("range must be one of 1h, 6h, 24h, 7d, 30d")
	}
	r, err := q.GetRelease(ctx, db.GetReleaseParams{ID: id, ProjectID: p.ProjectID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, huma.Error404NotFound("release not found")
	}
	if err != nil {
		return nil, nil, internalError("release", err)
	}
	ordering, err := q.GetProjectReleaseOrdering(ctx, p.ProjectID)
	if err != nil {
		return nil, nil, internalError("release ordering", err)
	}
	envs, err := releaseEnvironments(ctx, q, []uuid.UUID{id})
	if err != nil {
		return nil, nil, err
	}
	rc := &releaseCtx{
		row: releaseRow{r.ID, r.AppID, r.Version, r.SemverMajor, r.SemverMinor, r.SemverPatch, r.SemverPrerelease, r.SemverBuild,
			r.Commit, r.PreviousCommit, r.Url, r.Source, r.CommitCount, r.FirstSeen, r.LastSeen},
		envs: envs[id], ordering: ordering, span: rg.span, bucket: rg.bucket, project: p.ProjectID,
	}
	for i := range rc.envs {
		e := &rc.envs[i]
		switch {
		case in.Environment != "":
			if e.Name == in.Environment {
				rc.env = e
			}
		case rc.env == nil || e.LastSeen.After(rc.env.LastSeen):
			rc.env = e
		}
	}
	if in.Environment != "" && rc.env == nil {
		return nil, nil, huma.Error404NotFound("the release was not seen in environment " + in.Environment)
	}
	return rc, q, nil
}

// releaseFilter is the rollup and raw-table predicate of a release of app
// (nil: every app) in env.
func releaseFilter(project uuid.UUID, app *uuid.UUID, env, version string) (string, []any) {
	where, args := tenantFilter(project, env)
	if app != nil {
		where += " AND app_id = ?"
		args = append(args, *app)
	}
	return where + " AND release = ?", append(args, version)
}

// trafficWindow is the last span of a release's traffic: it ends with the
// minute it was last seen (at most now) and lasts span.
func trafficWindow(lastSeen, now time.Time, span time.Duration) (time.Time, time.Time) {
	limit := now.UTC().Truncate(time.Minute).Add(time.Minute)
	to := lastSeen.UTC().Truncate(time.Minute).Add(time.Minute)
	if to.After(limit) {
		to = limit
	}
	return to.Add(-span), to
}

// previousRelease finds the release before rc's in its environment in the
// project's ordering.
func (s *Service) previousRelease(ctx context.Context, q *db.Queries, rc *releaseCtx) (*db.ListAppReleasesInEnvironmentRow, error) {
	if rc.env == nil {
		return nil, nil
	}
	rows, err := q.ListAppReleasesInEnvironment(ctx, db.ListAppReleasesInEnvironmentParams{Environment: rc.env.Name, ProjectID: rc.project, AppID: rc.row.AppID})
	if err != nil {
		return nil, internalError("previous release", err)
	}
	es := make([]releases.Entry, len(rows))
	byID := make(map[uuid.UUID]int, len(rows))
	for i, r := range rows {
		es[i] = releases.Entry{ID: r.ID, Version: r.Version, FirstSeen: r.FirstSeen}
		es[i].Semver, es[i].Parsed = releases.FromColumns(r.SemverMajor, r.SemverMinor, r.SemverPatch, r.SemverPrerelease, r.SemverBuild)
		byID[r.ID] = i
	}
	prev, ok := releases.Previous(es, rc.row.ID, rc.ordering)
	if !ok {
		return nil, nil
	}
	return &rows[byID[prev.ID]], nil
}

func (s *Service) getRelease(ctx context.Context, in *releaseInput) (*releaseDetailOutput, error) {
	rc, q, err := s.loadRelease(ctx, in)
	if err != nil {
		return nil, err
	}
	out := &releaseDetailOutput{}
	b := &out.Body
	b.Release = rc.row.summary(rc.envs)
	b.Ordering, b.Range = rc.ordering, cmp.Or(in.Range, "24h")
	if rc.env == nil {
		return out, nil
	}
	b.Environment = rc.env.Name
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	now := s.now()
	cur := &ReleaseWindow{}
	cur.From, cur.To = trafficWindow(rc.env.LastSeen, now, rc.span)
	if cur.Metrics, err = s.releaseMetrics(qctx, rc.project, rc.row.AppID, rc.env.Name, rc.row.Version, cur.From, cur.To); err != nil {
		return nil, err
	}
	b.Current = cur
	prev, err := s.previousRelease(ctx, q, rc)
	if err != nil || prev == nil {
		return out, err
	}
	pr := &PreviousRelease{ID: prev.ID.String(), Version: prev.Version}
	pr.From, pr.To = trafficWindow(prev.LastSeen, now, rc.span)
	if pr.Metrics, err = s.releaseMetrics(qctx, rc.project, rc.row.AppID, rc.env.Name, prev.Version, pr.From, pr.To); err != nil {
		return nil, err
	}
	b.Previous = pr
	return out, nil
}

// releaseMetrics reads a release's metrics over [from, to) and its new
// Issues (the app's Issues whose first release it is, seen in env).
func (s *Service) releaseMetrics(ctx context.Context, project uuid.UUID, app *uuid.UUID, env, version string, from, to time.Time) (ReleaseMetrics, error) {
	where, args := releaseFilter(project, app, env, version)
	var (
		m                        ReleaseMetrics
		req, cli, srv, exc, excR uint64
		q                        []float32
	)
	if err := s.ch.QueryRow(ctx, `
		SELECT sum(requests), sum(client_errors), sum(server_errors), sum(exceptions), uniqMerge(exception_requests_non_5xx),
		       `+quantiles+`, uniqMerge(consumers)
		FROM api_releases_1m WHERE `+where+` AND bucket >= ? AND bucket < ?`, append(args, from, to)...,
	).Scan(&req, &cli, &srv, &exc, &excR, &q, &m.Consumers); err != nil {
		return m, internalError("release metrics", err)
	}
	m.ReleaseRates = ratesOf(req, cli, srv, excR)
	m.Exceptions = exc
	if req > 0 {
		m.P95Ms = quantile(q, 3)
	}
	// New Issues: the app's Issues first seen in this release that occurred
	// in env (internal/features/issues sets first_release as it counts).
	var n int64
	if err := s.releases.QueryRow(ctx, `
		SELECT count(*) FROM issues i
		WHERE i.project_id = $1 AND ($2::uuid IS NULL OR i.app_id = $2) AND i.first_release = $3
		  AND ($4 = '' OR EXISTS (SELECT 1 FROM issue_environment_counts c WHERE c.issue_id = i.id AND c.environment = $4))`,
		project, app, version, env).Scan(&n); err != nil {
		return m, internalError("release new issues", err)
	}
	m.NewIssues = int(n)
	return m, nil
}

// ------------------------------------------------------------- series

// ReleasePoint is one bucket of a release's series.
type ReleasePoint struct {
	TS           time.Time `json:"ts" doc:"Start of the bucket."`
	Requests     uint64    `json:"requests" doc:"Requests the release served."`
	ClientErrors uint64    `json:"client_errors" doc:"Of them answered 4xx."`
	ServerErrors uint64    `json:"server_errors" doc:"Of them answered 5xx."`
	P95Ms        float64   `json:"p95_ms" doc:"p95 latency; 0 without requests."`
	Share        float64   `json:"share" minimum:"0" maximum:"1" doc:"The release's share of the app's requests in the environment; 0 when the app had none."`
}

type releaseSeriesOutput struct {
	Body struct {
		Environment   string         `json:"environment" doc:"The environment read; empty when the release was seen in none (then no points)."`
		Range         string         `json:"range"`
		From          time.Time      `json:"from" doc:"Start of the first bucket."`
		To            time.Time      `json:"to" doc:"End of the last bucket (exclusive)."`
		BucketSeconds int            `json:"bucket_seconds"`
		Points        []ReleasePoint `json:"points" doc:"Every bucket of the range, oldest first, zero-filled."`
	}
}

func (s *Service) releaseSeries(ctx context.Context, in *releaseInput) (*releaseSeriesOutput, error) {
	rc, _, err := s.loadRelease(ctx, in)
	if err != nil {
		return nil, err
	}
	out := &releaseSeriesOutput{}
	b := &out.Body
	b.Range, b.BucketSeconds = cmp.Or(in.Range, "24h"), int(rc.bucket.Seconds())
	b.To = s.now().UTC().Truncate(rc.bucket).Add(rc.bucket)
	b.From = b.To.Add(-rc.span)
	b.Points = []ReleasePoint{}
	if rc.env == nil {
		return out, nil
	}
	b.Environment = rc.env.Name
	where, args := tenantFilter(rc.project, rc.env.Name)
	if rc.row.AppID != nil {
		where += " AND app_id = ?"
		args = append(args, *rc.row.AppID)
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	v := rc.row.Version
	rows, err := s.ch.Query(qctx, fmt.Sprintf(`
		SELECT toStartOfInterval(bucket, INTERVAL %d SECOND) AS ts,
		       sumIf(requests, release = ?), sumIf(client_errors, release = ?), sumIf(server_errors, release = ?), %s,
		       sum(requests)
		FROM api_releases_1m WHERE %s AND bucket >= ? AND bucket < ?
		GROUP BY ts ORDER BY ts`, int(rc.bucket.Seconds()), fmt.Sprintf(quantilesIf, "release = ?"), where),
		append([]any{v, v, v, v}, append(args, b.From, b.To)...)...)
	if err != nil {
		return nil, internalError("release series", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[int64]ReleasePoint{}
	for rows.Next() {
		var (
			pt  ReleasePoint
			q   []float32
			all uint64
		)
		if err := rows.Scan(&pt.TS, &pt.Requests, &pt.ClientErrors, &pt.ServerErrors, &q, &all); err != nil {
			return nil, internalError("release series", err)
		}
		if pt.Requests > 0 {
			pt.P95Ms = quantile(q, 3)
		}
		if all > 0 {
			pt.Share = math.Min(1, float64(pt.Requests)/float64(all))
		}
		got[pt.TS.Unix()] = pt
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("release series", err)
	}
	for t := b.From; t.Before(b.To); t = t.Add(rc.bucket) {
		pt := got[t.Unix()]
		pt.TS = t
		b.Points = append(b.Points, pt)
	}
	return out, nil
}

// ---------------------------------------------------------- endpoints

// ReleaseEndpoint is one endpoint of the previous release (before) and this
// one (after).
type ReleaseEndpoint struct {
	Method string    `json:"method" doc:"HTTP method."`
	Path   string    `json:"path" doc:"Route template."`
	Change string    `json:"change" enum:"compared,new,gone" doc:"compared: both releases served it; new: only this release; gone: only the previous one."`
	Before splitSide `json:"before" doc:"The previous release over the last range of its traffic."`
	After  splitSide `json:"after" doc:"This release over the last range of its traffic."`
}

// ReleaseRef names a release.
type ReleaseRef struct {
	ID      string `json:"id" format:"uuid"`
	Version string `json:"version"`
}

type releaseEndpointsOutput struct {
	Body struct {
		Environment string            `json:"environment" doc:"The environment compared; empty when the release was seen in none."`
		Previous    *ReleaseRef       `json:"previous" required:"true" doc:"The release compared against; null when there is none."`
		Endpoints   []ReleaseEndpoint `json:"endpoints" doc:"Compared endpoints by biggest regression first, then new, then gone (at most 500)."`
	}
}

func (s *Service) releaseEndpoints(ctx context.Context, in *releaseInput) (*releaseEndpointsOutput, error) {
	rc, q, err := s.loadRelease(ctx, in)
	if err != nil {
		return nil, err
	}
	out := &releaseEndpointsOutput{}
	out.Body.Endpoints = []ReleaseEndpoint{}
	if rc.env == nil {
		return out, nil
	}
	out.Body.Environment = rc.env.Name
	prev, err := s.previousRelease(ctx, q, rc)
	if err != nil {
		return nil, err
	}
	now := s.now()
	from, to := trafficWindow(rc.env.LastSeen, now, rc.span)
	after := endpointdiff.Side{Cond: "release = ? AND timestamp >= ? AND timestamp < ?", Args: []any{rc.row.Version, from, to}}
	before := endpointdiff.Side{Cond: "0"}
	cond := "(release = ? AND timestamp >= ? AND timestamp < ?)"
	condArgs := []any{rc.row.Version, from, to}
	if prev != nil {
		out.Body.Previous = &ReleaseRef{ID: prev.ID.String(), Version: prev.Version}
		pf, pt := trafficWindow(prev.LastSeen, now, rc.span)
		before = endpointdiff.Side{Cond: "release = ? AND timestamp >= ? AND timestamp < ?", Args: []any{prev.Version, pf, pt}}
		cond = "(" + cond + " OR (release = ? AND timestamp >= ? AND timestamp < ?))"
		condArgs = append(condArgs, prev.Version, pf, pt)
	}
	where, args := tenantFilter(rc.project, rc.env.Name)
	if rc.row.AppID != nil {
		where += " AND app_id = ?"
		args = append(args, *rc.row.AppID)
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	eps, err := s.compareEndpoints(qctx, "release endpoints", endpointdiff.Raw, where+" AND "+cond, append(args, condArgs...), before, after)
	if err != nil {
		return nil, err
	}
	for _, e := range eps {
		out.Body.Endpoints = append(out.Body.Endpoints, ReleaseEndpoint(e))
	}
	return out, nil
}

// ------------------------------------------------------------ deploys

// ReleaseDeploy is one deploy of a release.
type ReleaseDeploy struct {
	ID          string    `json:"id" doc:"The deploy's id, for GET /api/v1/deploys/{id}."`
	DeployedAt  time.Time `json:"deployed_at"`
	Environment string    `json:"environment"`
	Commit      string    `json:"commit" doc:"Empty when not reported."`
	URL         string    `json:"url" doc:"Empty when not reported."`
	ReceivedAt  time.Time `json:"received_at"`
}

type releaseDeploysOutput struct {
	Body struct {
		Deploys []ReleaseDeploy `json:"deploys" doc:"Newest first, at most 100."`
	}
}

// ReleaseIDInput names one release; exported so Huma reads the fields of
// types embedding it.
type ReleaseIDInput struct {
	ProjectInput
	ID string `path:"id" format:"uuid" doc:"Release id."`
}

func (s *Service) releaseDeploys(ctx context.Context, in *ReleaseIDInput) (*releaseDeploysOutput, error) {
	rc, _, err := s.loadRelease(ctx, &releaseInput{ProjectInput: in.ProjectInput, ID: in.ID})
	if err != nil {
		return nil, err
	}
	app := uuid.Nil
	if rc.row.AppID != nil {
		app = *rc.row.AppID
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT `+deployIDExpr+`, deployed_at, environment, commit, url, min(received_at)
		FROM api_deploys WHERE project_id = ? AND app_id = ? AND release = ?
		GROUP BY app_id, environment, release, commit, url, deployed_at
		ORDER BY deployed_at DESC LIMIT ?`, rc.project, app, rc.row.Version, maxReleaseDeploy)
	if err != nil {
		return nil, internalError("release deploys", err)
	}
	defer func() { _ = rows.Close() }()
	out := &releaseDeploysOutput{}
	out.Body.Deploys = []ReleaseDeploy{}
	for rows.Next() {
		var d ReleaseDeploy
		if err := rows.Scan(&d.ID, &d.DeployedAt, &d.Environment, &d.Commit, &d.URL, &d.ReceivedAt); err != nil {
			return nil, internalError("release deploys", err)
		}
		out.Body.Deploys = append(out.Body.Deploys, d)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("release deploys", err)
	}
	return out, nil
}

// ------------------------------------------------------------ commits

// ReleaseCommitFile is one file a commit touched.
type ReleaseCommitFile struct {
	Path   string `json:"path"`
	Change string `json:"change" enum:"A,M,D,R" doc:"A added, M modified, D deleted, R renamed."`
}

// ReleaseCommitOut is one commit of a release.
type ReleaseCommitOut struct {
	SHA         string              `json:"sha"`
	Position    int                 `json:"position" doc:"Order CI sent it in; 0 is the head."`
	Repository  string              `json:"repository"`
	Message     string              `json:"message"`
	AuthorName  string              `json:"author_name"`
	AuthorEmail string              `json:"author_email"`
	CommittedAt *time.Time          `json:"committed_at" required:"true" nullable:"true"`
	Files       []ReleaseCommitFile `json:"files"`
}

type releaseCommitsInput struct {
	ReleaseIDInput
	Cursor string `query:"cursor" maxLength:"16" doc:"next_cursor of the previous page."`
	Limit  int    `query:"limit" minimum:"1" maximum:"500" default:"100"`
}

type releaseCommitsOutput struct {
	Body struct {
		Total      int                `json:"total" doc:"Commits the release has."`
		Commits    []ReleaseCommitOut `json:"commits"`
		NextCursor string             `json:"next_cursor" doc:"Empty on the last page."`
	}
}

func (s *Service) releaseCommits(ctx context.Context, in *releaseCommitsInput) (*releaseCommitsOutput, error) {
	rc, q, err := s.loadRelease(ctx, &releaseInput{ProjectInput: in.ProjectInput, ID: in.ID})
	if err != nil {
		return nil, err
	}
	after := int64(-1)
	if in.Cursor != "" {
		if after, err = strconv.ParseInt(in.Cursor, 10, 32); err != nil || after < 0 {
			return nil, huma.Error422UnprocessableEntity("invalid cursor; pass next_cursor of the previous page")
		}
	}
	limit := in.Limit
	if limit <= 0 || limit > maxCommitPage {
		limit = 100
	}
	rows, err := q.ListReleaseCommits(ctx, db.ListReleaseCommitsParams{ReleaseID: rc.row.ID, AfterPosition: int32(after), RowLimit: int32(limit) + 1})
	if err != nil {
		return nil, internalError("release commits", err)
	}
	out := &releaseCommitsOutput{}
	out.Body.Total = int(rc.row.CommitCount)
	out.Body.Commits = []ReleaseCommitOut{}
	if len(rows) > limit {
		rows = rows[:limit]
		out.Body.NextCursor = strconv.Itoa(int(rows[limit-1].Position))
	}
	for _, r := range rows {
		files := []ReleaseCommitFile{}
		if len(r.Files) > 0 {
			if err := json.Unmarshal(r.Files, &files); err != nil {
				return nil, internalError("release commit files", err)
			}
		}
		out.Body.Commits = append(out.Body.Commits, ReleaseCommitOut{
			SHA: r.Sha, Position: int(r.Position), Repository: r.Repository, Message: r.Message,
			AuthorName: r.AuthorName, AuthorEmail: r.AuthorEmail, CommittedAt: utcTime(r.CommittedAt), Files: files,
		})
	}
	return out, nil
}
