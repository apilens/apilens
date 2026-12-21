package query

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sort"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/extlinks"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
)

// The Errors page: Issues. An Issue's identity, status and first and last seen
// live in Postgres (internal/issues keeps them); the counts, sparklines and
// affected consumers in a range come from the error rollups
// (api_errors_1m / _1h), and the sample events from the exception logs. Listing
// Issues reads the stored Issues and counts and never re-hashes raw logs.

const (
	maxIssueCandidates = 1000
	issueSamples       = 10
)

// issueRanges maps a range to its span, series bucket and rollup table.
var issueRanges = map[string]struct {
	span, bucket time.Duration
	table        string
}{
	"1h":  {time.Hour, 5 * time.Minute, "api_errors_1m"},
	"6h":  {6 * time.Hour, 30 * time.Minute, "api_errors_1m"},
	"24h": {24 * time.Hour, time.Hour, "api_errors_1m"},
	"7d":  {7 * 24 * time.Hour, 6 * time.Hour, "api_errors_1h"},
	"30d": {30 * 24 * time.Hour, 24 * time.Hour, "api_errors_1h"},
}

// WithIssues enables the Issue operations over the Postgres pool; without it
// they answer 503.
func (s *Service) WithIssues(pool db.DBTX) *Service {
	s.issues = pool
	return s
}

// IssueRangeInput is the project, range and environment of the Issue reads. It is exported so Huma reads the fields of types embedding it.
type IssueRangeInput struct {
	ProjectInput
	Env   string `query:"env" maxLength:"64" doc:"Environment name; empty means all. Counts, series and consumers cover only it."`
	Range string `query:"range" enum:"1h,6h,24h,7d,30d" default:"7d" doc:"Time range ending now, for the counts, series and affected consumers."`
}

type issuesInput struct {
	IssueRangeInput
	Status string `query:"status" enum:"unresolved,resolved,ignored" doc:"Only Issues in this status; empty means unresolved and resolved: ignored Issues are hidden unless asked for."`
	App    string `query:"app" format:"uuid" doc:"Only Issues of this app. An app of another project matches nothing."`
	Source string `query:"source" enum:"exception,response,performance" doc:"Only Issues of this source kind: exception for exceptions, response for error responses, performance for the patterns found in stored traces; empty means all."`
	Sort   string `query:"sort" enum:"last_seen,occurrences" default:"last_seen" doc:"last_seen: most recently seen first. occurrences: most occurrences in the range first."`
	Limit  int    `query:"limit" minimum:"1" maximum:"100" default:"50" doc:"Most Issues returned."`
}

type issueInput struct {
	IssueRangeInput
	Issue string `path:"issue" format:"uuid" doc:"Issue id."`
}

// IssueEnvironment is an Issue's occurrences in one environment.
type IssueEnvironment struct {
	Name             string    `json:"name" doc:"Environment name."`
	Occurrences      uint64    `json:"occurrences" doc:"Occurrences since the Issue was first seen."`
	RangeOccurrences uint64    `json:"range_occurrences" doc:"Occurrences in the range."`
	FirstSeen        time.Time `json:"first_seen" doc:"First occurrence in this environment."`
	LastSeen         time.Time `json:"last_seen" doc:"Latest occurrence in this environment."`
}

// IssueSummary is one Issue of the Errors list.
type IssueSummary struct {
	ID                 string             `json:"id" doc:"Issue id (UUID)."`
	AppID              string             `json:"app_id" doc:"App id (UUID). One Issue per app across environments."`
	App                string             `json:"app" doc:"App slug."`
	AppName            string             `json:"app_name" doc:"App display name."`
	Source             string             `json:"source" enum:"exception,response,performance" doc:"What raised the Issue. A performance Issue is a pattern found in stored traces; it has a detector and never raises an Alert."`
	Detector           string             `json:"detector,omitempty" enum:"n_plus_one_query,slow_query,repeated_http_call" doc:"The detector that found a performance Issue: an N+1 query, a slow query or a repeated outbound call."`
	Title              string             `json:"title" doc:"The first exception message seen."`
	Culprit            string             `json:"culprit" doc:"The top in-app frame, else the normalised message."`
	Fingerprint        string             `json:"fingerprint" doc:"16 hex digits grouping the occurrences."`
	FingerprintVersion int                `json:"fingerprint_version" doc:"Algorithm version of the Fingerprint."`
	Status             string             `json:"status" enum:"unresolved,resolved,ignored" doc:"Triage status."`
	FirstSeen          time.Time          `json:"first_seen" doc:"First occurrence in any environment, to the minute."`
	LastSeen           time.Time          `json:"last_seen" doc:"Latest occurrence in any environment, to the minute."`
	Occurrences        uint64             `json:"occurrences" doc:"Occurrences in the range (and environment)."`
	AffectedConsumers  uint64             `json:"affected_consumers" doc:"Distinct consumers hit in the range; Anonymous traffic counts as one."`
	Series             []uint64           `json:"series" doc:"Occurrences per bucket, aligned with buckets."`
	Environments       []IssueEnvironment `json:"environments" doc:"Occurrences per environment, by name."`
	StatusCode         *uint16            `json:"status_code,omitempty" doc:"Status code of the responses, for a response Issue."`
	ServerCaused       string             `json:"server_caused,omitempty" enum:"suggested,confirmed,rejected" doc:"A 4xx response Issue: suggested (its message reads like a server fault; counts as a server failure until rejected), confirmed or rejected by a person."`
	Example            string             `json:"example,omitempty" doc:"One redacted example of the raw response message, for a response Issue."`
	Regressed          bool               `json:"regressed" doc:"True when the Issue was resolved and then occurred again; cleared by the next triage action."`
	RegressedAt        *time.Time         `json:"regressed_at,omitempty" doc:"The minute the Issue came back, when regressed."`
	ResolvedAt         *time.Time         `json:"resolved_at,omitempty" doc:"When the Issue was resolved, while it is resolved."`
	ResolvedBy         string             `json:"resolved_by,omitempty" doc:"Who resolved it: the person's name or email, or \"system\" for the 14-day auto-resolve."`
	IgnoredAt          *time.Time         `json:"ignored_at,omitempty" doc:"When the Issue was ignored, while it is ignored."`
	IgnoredBy          string             `json:"ignored_by,omitempty" doc:"Who ignored it: the person's name or email."`
	FirstRelease       *string            `json:"first_release" required:"true" nullable:"true" doc:"The release of the app the Issue first occurred in; null when its first occurrences named no release."`
	LastRelease        *string            `json:"last_release" required:"true" nullable:"true" doc:"The latest release, in the project's release ordering, the Issue occurred in; null when no occurrence named a release."`
	Resolution         string             `json:"resolution" enum:"none,now,next_release,in_release,in_commit" doc:"How a resolved Issue was resolved, which decides what brings it back: now (any later occurrence; also the 14-day auto-resolve), next_release (an occurrence in a release after resolved_in_release), in_release (an occurrence in a release after resolved_in_release), in_commit (an occurrence in a release after the first release holding resolved_in_commit). none while not resolved, and for Issues resolved before resolutions existed (they act as now)."`
	ResolvedInRelease  *string            `json:"resolved_in_release" required:"true" nullable:"true" doc:"next_release: the app's latest release when it was resolved (null when it had none: any release brings it back). in_release: the release named. in_commit: the first release holding the commit, null until one is seen."`
	ResolvedInCommit   *string            `json:"resolved_in_commit" required:"true" nullable:"true" doc:"The commit sha (or its prefix) of an in_commit resolution."`
	RegressedInRelease *string            `json:"regressed_in_release" required:"true" nullable:"true" doc:"The release whose occurrence brought the Issue back, while regressed; null when that occurrence named none."`
	ReleaseIDs         map[string]string  `json:"release_ids" doc:"Release id (for GET /api/v1/releases/{id}) of each version named above that is a release of the Issue's app, by version."`
}

type issueListOutput struct {
	Body struct {
		Range         string         `json:"range" doc:"The range read."`
		From          time.Time      `json:"from" doc:"Start of the range (inclusive, bucket-aligned)."`
		To            time.Time      `json:"to" doc:"End of the range (exclusive, bucket-aligned)."`
		BucketSeconds int            `json:"bucket_seconds" doc:"Length of a series bucket."`
		Buckets       []time.Time    `json:"buckets" doc:"Start of each series bucket."`
		Issues        []IssueSummary `json:"issues" doc:"Issues with occurrences in the range."`
	}
}

// IssueRequest is the request that raised a sample event.
type IssueRequest struct {
	Method     string `json:"method" doc:"HTTP method."`
	Path       string `json:"path" doc:"Route template."`
	StatusCode uint16 `json:"status_code" doc:"Status code the request got."`
	ConsumerID string `json:"consumer_id" doc:"Consumer id; empty for Anonymous traffic."`
}

// IssueSample is one occurrence of an Issue.
type IssueSample struct {
	Timestamp   time.Time         `json:"timestamp" doc:"When it was raised."`
	Environment string            `json:"environment" doc:"Environment name."`
	Message     string            `json:"message" doc:"The exception message."`
	StackTrace  string            `json:"stack_trace" doc:"The stack trace."`
	Stack       *stacktrace.Stack `json:"stack,omitempty" doc:"The stack trace parsed into frames at ingest, innermost frame first, for Python, Node and JVM stacks; absent for other runtimes."`
	TraceID     string            `json:"trace_id" doc:"Trace of the request that raised it; empty when unknown."`
	Release     string            `json:"release" doc:"Release of the app."`
	Request     IssueRequest      `json:"request" doc:"The request that raised it."`
	RequestID   string            `json:"request_id" doc:"Id of that request for GET /api/v1/requests/{id}; empty when the request is not kept."`
	commit      string
}

type issueDetailOutput struct {
	Body struct {
		IssueSummary
		From             time.Time             `json:"from" doc:"Start of the range (inclusive, bucket-aligned)."`
		To               time.Time             `json:"to" doc:"End of the range (exclusive, bucket-aligned)."`
		BucketSeconds    int                   `json:"bucket_seconds" doc:"Length of a series bucket."`
		Buckets          []time.Time           `json:"buckets" doc:"Start of each series bucket."`
		Samples          []IssueSample         `json:"samples" doc:"The latest occurrences in the range, newest first."`
		Evidence         []PerformanceEvidence `json:"evidence" doc:"A performance Issue: the latest traces in the range the pattern was found in, newest first (at most 10). Empty for the other kinds. Occurrences of a performance Issue count stored traces only."`
		Links            []ExternalLink        `json:"links" doc:"URLs people linked to the Issue, oldest first."`
		Incidents        []IssueIncident       `json:"incidents" doc:"The Incidents the Issue caused (role cause) or contributed to (role related), newest first."`
		CurrentRelease   *string               `json:"current_release" required:"true" nullable:"true" doc:"The app's latest release in the project's release ordering, what \"resolve in current release\" resolves in; null when the app has none."`
		CurrentReleaseID *string               `json:"current_release_id" required:"true" nullable:"true" format:"uuid" doc:"Its release id."`
		ReleaseOrdering  string                `json:"release_ordering" enum:"time,semver" doc:"The project's release ordering, which decides the next release and what is later."`
		Stack            *stacktrace.Stack     `json:"stack,omitempty" doc:"The Issue's representative stack: the frames of its latest occurrence, kept after the raw logs expire. Absent for response Issues and runtimes the parser does not read."`
		Suspect          *Suspect              `json:"suspect" required:"true" doc:"The commit most likely to have introduced an exception Issue: the newest commit of its first release (or the release it regressed in, or one of the two before) that changed the file of its top in-app frame, or with a GitHub connection the commit blame names for the frame's line. Null when none is known or the last one was dismissed."`
	}
}

// IssueIncident is an Incident an Issue caused or contributed to.
type IssueIncident struct {
	ID        string    `json:"id" format:"uuid"`
	Ref       int32     `json:"ref"`
	Reference string    `json:"reference" example:"INC-42"`
	Title     string    `json:"title"`
	State     string    `json:"state" enum:"open,acknowledged,resolved"`
	Severity  string    `json:"severity" enum:"critical,high,medium,low"`
	StartedAt time.Time `json:"started_at"`
	Role      string    `json:"role" enum:"cause,related" doc:"cause: the Issue is the Incident's Cause. related: it is one of the Incident's Related issues."`
}

// IssueServerCausedPath marks a 4xx response Fingerprint as server-caused or not.
const IssueServerCausedPath = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/issues/server-caused"

type setServerCausedInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Body    struct {
		App         string `json:"app_id" format:"uuid" doc:"App id (UUID) of the response Fingerprint."`
		Fingerprint string `json:"fingerprint" pattern:"^[0-9a-f]{16}$" doc:"Fingerprint of the 4xx response."`
		State       string `json:"state" enum:"confirmed,rejected" doc:"confirmed: the responses are server failures and count in Error burn. rejected: they are ordinary client errors again; the Issue is ignored so the choice is remembered."`
	}
}

// IssueStatusPath is the triage operation: the project is in the path so the guard checks respond_incidents.
const IssueStatusPath = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/issues/{issue}/status"

type setIssueStatusInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Issue   string `path:"issue" format:"uuid" doc:"Issue id."`
	Body    struct {
		Status     string `json:"status" enum:"unresolved,resolved,ignored" doc:"resolved resolves; ignored ignores; unresolved unresolves or un-ignores."`
		Resolution string `json:"resolution,omitempty" enum:"now,next_release,in_release,in_commit" doc:"With status resolved, how: now (default; any later occurrence brings it back), next_release (only an occurrence in a release after the app's latest one does), in_release (only one in a release after release does), in_commit (only one in a release after the first release holding commit does). Order is the project's release ordering."`
		Release    string `json:"release,omitempty" maxLength:"128" doc:"in_release: the version it is resolved in; empty: the app's latest release (the current one)."`
		Commit     string `json:"commit,omitempty" maxLength:"64" doc:"in_commit: the commit sha that fixes it, or a prefix of at least 4 hex digits."`
	}
}

type issueStatusOutput struct{ Body IssueSummary }

func registerIssues(api huma.API, s *Service, guard *authz.Guard) {
	session := []map[string][]string{{authn.SchemeSession: {}}}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "set-issue-status", Method: http.MethodPut, Path: IssueStatusPath, Summary: "Resolve, ignore or unresolve an Issue",
		Description: "Sets the Issue's triage status and records who acted and when. Resolving a resolved Issue changes nothing. " +
			"Needs a user session with respond_incidents on the project (editors and above); 403 for viewers, 401 for the read key.",
		Tags: []string{server.TagProjects}, Security: session, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectRespondIncidents)},
	}, identity.CodeForbidden, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable), s.setIssueStatus)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "set-issue-server-caused", Method: http.MethodPut, Path: IssueServerCausedPath, Summary: "Confirm or reject a 4xx response Fingerprint as server-caused",
		Description: "Marks the responses of a 4xx Fingerprint as server failures (confirmed) or as ordinary client errors (rejected) and returns its Issue, " +
			"creating the Issue when the Fingerprint has none yet. The choice sticks for the Fingerprint. " +
			"Needs a user session with respond_incidents on the project (editors and above); 403 for viewers, 401 for the read key; " +
			"404 when no stored response has the Fingerprint; 422 for a 5xx or an exception Fingerprint.",
		Tags: []string{server.TagProjects}, Security: session, Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectRespondIncidents)},
	}, identity.CodeForbidden, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable), s.setServerCaused)

	op := func(id, path, summary, description string) huma.Operation {
		return huma.Operation{OperationID: id, Method: http.MethodGet, Path: path, Summary: summary, Description: description + readAccess, Tags: []string{"Dashboard"}, Security: security}
	}
	huma.Register(api, op("list-issues", "/api/v1/issues", "Issues: exceptions grouped by Fingerprint",
		"The project's Issues with occurrences in the range, each with its app, status, first and last seen, occurrences, affected consumers, "+
			"a sparkline and its environments. Filter by status, app and environment; sort by last seen or occurrences."), s.listIssues)
	huma.Register(api, op("get-issue", "/api/v1/issues/{issue}", "Issue detail: occurrences over time, environments and sample events",
		"One Issue with its occurrences per bucket, counts per environment, affected consumers and the latest sample events, each with its stack "+
			"trace and the request that raised it. An unknown Issue, or another project's, answers 404."), s.getIssue)
}

type issueWindow struct {
	name     string
	from, to time.Time
	bucket   time.Duration
	table    string
}

func (w issueWindow) buckets() []time.Time {
	var out []time.Time
	for t := w.from; t.Before(w.to); t = t.Add(w.bucket) {
		out = append(out, t)
	}
	return out
}

func (s *Service) issueWindow(name string) issueWindow {
	if name == "" {
		name = "7d"
	}
	r := issueRanges[name]
	to := s.now().UTC().Truncate(r.bucket).Add(r.bucket)
	return issueWindow{name: name, from: to.Add(-r.span - r.bucket), to: to, bucket: r.bucket, table: r.table}
}

type issueKey struct {
	app         uuid.UUID
	fingerprint string
	version     uint8
}

type issueRow struct {
	IssueSummary
	key   issueKey
	stack []byte
}

func (s *Service) issuePool() (db.DBTX, error) {
	if s.issues == nil {
		return nil, huma.Error503ServiceUnavailable("issues unavailable")
	}
	return s.issues, nil
}

// storedIssues reads the Issues of the project matching the filters, newest
// first, with their per-environment lifetime counts.
func (s *Service) storedIssues(ctx context.Context, project uuid.UUID, status, source string, app, id *uuid.UUID, limit int) ([]issueRow, error) {
	pool, err := s.issuePool()
	if err != nil {
		return nil, err
	}
	rows, err := pool.Query(ctx, `
		SELECT i.id, i.app_id, a.slug, a.name, i.source, i.title, i.culprit, i.fingerprint, i.fingerprint_version, i.status, i.first_seen, i.last_seen,
			i.regressed, i.regressed_at, i.resolved_at, i.resolved_by_system, COALESCE(NULLIF(ru.name, ''), ru.email::text, ''),
			i.ignored_at, COALESCE(NULLIF(iu.name, ''), iu.email::text, ''), i.status_code, COALESCE(i.server_caused, ''), i.example, i.detector, i.stack_frames,
			i.first_release, i.last_release, i.resolution, i.resolved_in_release, i.resolved_in_commit, i.regressed_in_release
		FROM issues i JOIN apps a ON a.id = i.app_id
		LEFT JOIN users ru ON ru.id = i.resolved_by LEFT JOIN users iu ON iu.id = i.ignored_by
		WHERE i.project_id = $1 AND (($2::text = '' AND ($4::uuid IS NOT NULL OR i.status <> 'ignored')) OR i.status = $2) AND ($3::uuid IS NULL OR i.app_id = $3) AND ($4::uuid IS NULL OR i.id = $4) AND ($6::text = '' OR i.source = $6)
		ORDER BY i.last_seen DESC, i.id LIMIT $5`, project, status, app, id, limit, source)
	if err != nil {
		return nil, internalError("issues", err)
	}
	defer rows.Close()
	var out []issueRow
	byID := map[string]*issueRow{}
	for rows.Next() {
		var r issueRow
		var appID, issueID uuid.UUID
		var version int16
		var bySystem bool
		var statusCode *int32
		if err := rows.Scan(&issueID, &appID, &r.App, &r.AppName, &r.Source, &r.Title, &r.Culprit, &r.Fingerprint, &version, &r.Status, &r.FirstSeen, &r.LastSeen,
			&r.Regressed, &r.RegressedAt, &r.ResolvedAt, &bySystem, &r.ResolvedBy, &r.IgnoredAt, &r.IgnoredBy, &statusCode, &r.ServerCaused, &r.Example, &r.Detector, &r.stack,
			&r.FirstRelease, &r.LastRelease, &r.Resolution, &r.ResolvedInRelease, &r.ResolvedInCommit, &r.RegressedInRelease); err != nil {
			return nil, internalError("issues", err)
		}
		if bySystem {
			r.ResolvedBy = "system"
		}
		if statusCode != nil {
			code := uint16(*statusCode)
			r.StatusCode = &code
		}
		for _, t := range []**time.Time{&r.RegressedAt, &r.ResolvedAt, &r.IgnoredAt} {
			if *t != nil {
				u := (**t).UTC()
				*t = &u
			}
		}
		r.ID, r.AppID, r.FingerprintVersion = issueID.String(), appID.String(), int(version)
		r.FirstSeen, r.LastSeen = r.FirstSeen.UTC(), r.LastSeen.UTC()
		r.key = issueKey{appID, r.Fingerprint, uint8(version)}
		r.Environments = []IssueEnvironment{}
		r.Series = []uint64{}
		r.ReleaseIDs = map[string]string{}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("issues", err)
	}
	for i := range out {
		byID[out[i].ID] = &out[i]
	}
	ids := make([]uuid.UUID, 0, len(out))
	for _, r := range out {
		ids = append(ids, uuid.MustParse(r.ID))
	}
	if err := fillReleaseIDs(ctx, pool, project, out); err != nil {
		return nil, err
	}
	envRows, err := pool.Query(ctx, `SELECT issue_id, environment, occurrences, first_seen, last_seen FROM issue_environment_counts WHERE issue_id = ANY($1) ORDER BY environment`, ids)
	if err != nil {
		return nil, internalError("issue environments", err)
	}
	defer envRows.Close()
	for envRows.Next() {
		var id uuid.UUID
		var e IssueEnvironment
		var n int64
		if err := envRows.Scan(&id, &e.Name, &n, &e.FirstSeen, &e.LastSeen); err != nil {
			return nil, internalError("issue environments", err)
		}
		e.Occurrences, e.FirstSeen, e.LastSeen = uint64(n), e.FirstSeen.UTC(), e.LastSeen.UTC()
		if r := byID[id.String()]; r != nil {
			r.Environments = append(r.Environments, e)
		}
	}
	return out, envRows.Err()
}

// fillRangeCounts sets the occurrences, per-environment range occurrences and
// affected consumers of rows from the rollup over w (and environment env).
func (s *Service) fillRangeCounts(ctx context.Context, project uuid.UUID, w issueWindow, env string, rows []issueRow) error {
	if len(rows) == 0 {
		return nil
	}
	where, args := "project_id = ? AND source IN ('exception', 'response', 'performance') AND bucket >= ? AND bucket < ?", []any{project, w.from, w.to}
	if env != "" {
		where, args = where+" AND environment = ?", append(args, env)
	}
	index := map[issueKey]*issueRow{}
	fps := make([]string, 0, len(rows))
	for i := range rows {
		index[rows[i].key] = &rows[i]
		fps = append(fps, rows[i].Fingerprint)
	}
	where, args = where+" AND fingerprint IN ?", append(args, fps)

	qctx, cancel := queryCtx(ctx)
	defer cancel()
	cur, err := s.ch.Query(qctx, "SELECT app_id, fingerprint, fingerprint_version, environment, sum(occurrences) FROM "+w.table+" WHERE "+where+
		" GROUP BY app_id, fingerprint, fingerprint_version, environment", args...)
	if err != nil {
		return internalError("issue counts", err)
	}
	for cur.Next() {
		var k issueKey
		var envName string
		var n uint64
		if err := cur.Scan(&k.app, &k.fingerprint, &k.version, &envName, &n); err != nil {
			_ = cur.Close()
			return internalError("issue counts", err)
		}
		r := index[k]
		if r == nil {
			continue
		}
		r.Occurrences += n
		for i := range r.Environments {
			if r.Environments[i].Name == envName {
				r.Environments[i].RangeOccurrences = n
			}
		}
	}
	_ = cur.Close()
	if err := cur.Err(); err != nil {
		return internalError("issue counts", err)
	}

	cons, err := s.ch.Query(qctx, "SELECT app_id, fingerprint, fingerprint_version, uniqMerge(consumers) FROM "+w.table+" WHERE "+where+
		" GROUP BY app_id, fingerprint, fingerprint_version", args...)
	if err != nil {
		return internalError("issue consumers", err)
	}
	defer func() { _ = cons.Close() }()
	for cons.Next() {
		var k issueKey
		var n uint64
		if err := cons.Scan(&k.app, &k.fingerprint, &k.version, &n); err != nil {
			return internalError("issue consumers", err)
		}
		if r := index[k]; r != nil {
			r.AffectedConsumers = n
		}
	}
	return cons.Err()
}

// fillSeries sets the occurrences per bucket of w for rows.
func (s *Service) fillSeries(ctx context.Context, project uuid.UUID, w issueWindow, env string, rows []issueRow) error {
	if len(rows) == 0 {
		return nil
	}
	n := len(w.buckets())
	index := map[issueKey]*issueRow{}
	fps := make([]string, 0, len(rows))
	for i := range rows {
		rows[i].Series = make([]uint64, n)
		index[rows[i].key] = &rows[i]
		fps = append(fps, rows[i].Fingerprint)
	}
	where, args := "project_id = ? AND source IN ('exception', 'response', 'performance') AND bucket >= ? AND bucket < ? AND fingerprint IN ?", []any{project, w.from, w.to, fps}
	if env != "" {
		where, args = where+" AND environment = ?", append(args, env)
	}
	args = append([]any{int(w.bucket / time.Second)}, args...)
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	cur, err := s.ch.Query(qctx, "SELECT app_id, fingerprint, fingerprint_version, toStartOfInterval(bucket, INTERVAL ? SECOND) AS t, sum(occurrences) FROM "+w.table+
		" WHERE "+where+" GROUP BY app_id, fingerprint, fingerprint_version, t", args...)
	if err != nil {
		return internalError("issue series", err)
	}
	defer func() { _ = cur.Close() }()
	for cur.Next() {
		var k issueKey
		var t time.Time
		var c uint64
		if err := cur.Scan(&k.app, &k.fingerprint, &k.version, &t, &c); err != nil {
			return internalError("issue series", err)
		}
		i := int(t.UTC().Sub(w.from) / w.bucket)
		if r := index[k]; r != nil && i >= 0 && i < n {
			r.Series[i] += c
		}
	}
	return cur.Err()
}

func (s *Service) setServerCaused(ctx context.Context, in *setServerCausedInput) (*issueStatusOutput, error) {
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
	app, err := uuid.Parse(in.Body.App)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("app_id must be a UUID")
	}
	var owned bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM apps WHERE id = $1 AND project_id = $2)`, app, t.ProjectID).Scan(&owned); err != nil {
		return nil, internalError("set server-caused", err)
	}
	if !owned {
		return nil, huma.Error404NotFound("app not found")
	}
	id, err := issues.MarkServerCaused(ctx, pool, s.ch, t.ProjectID, app, in.Body.Fingerprint, in.Body.State, *user, s.now())
	switch {
	case errors.Is(err, issues.ErrUnknownFingerprint):
		return nil, huma.Error404NotFound("no response has this fingerprint")
	case errors.Is(err, issues.ErrNotClientError):
		return nil, huma.Error422UnprocessableEntity("only a 4xx response fingerprint can be server-caused")
	case err != nil:
		return nil, internalError("set server-caused", err)
	}
	rows, err := s.storedIssues(ctx, t.ProjectID, "", "", nil, &id, 1)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, huma.Error404NotFound("issue not found")
	}
	return &issueStatusOutput{Body: rows[0].IssueSummary}, nil
}

func (s *Service) listIssues(ctx context.Context, in *issuesInput) (*issueListOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	var app *uuid.UUID
	if in.App != "" {
		id, err := uuid.Parse(in.App)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("app must be a UUID")
		}
		app = &id
	}
	w := s.issueWindow(in.Range)
	rows, err := s.storedIssues(ctx, p.ProjectID, in.Status, in.Source, app, nil, maxIssueCandidates)
	if err != nil {
		return nil, err
	}
	if err := s.fillRangeCounts(ctx, p.ProjectID, w, in.Env, rows); err != nil {
		return nil, err
	}
	active := rows[:0]
	for _, r := range rows {
		if r.Occurrences > 0 {
			active = append(active, r)
		}
	}
	rows = active
	if in.Sort == "occurrences" {
		sort.SliceStable(rows, func(i, j int) bool { return rows[i].Occurrences > rows[j].Occurrences })
	}
	if limit := in.Limit; limit > 0 && len(rows) > limit {
		rows = rows[:limit]
	}
	if err := s.fillSeries(ctx, p.ProjectID, w, in.Env, rows); err != nil {
		return nil, err
	}
	out := &issueListOutput{}
	out.Body.Range, out.Body.From, out.Body.To = w.name, w.from, w.to
	out.Body.BucketSeconds, out.Body.Buckets = int(w.bucket/time.Second), w.buckets()
	out.Body.Issues = make([]IssueSummary, 0, len(rows))
	for _, r := range rows {
		out.Body.Issues = append(out.Body.Issues, r.IssueSummary)
	}
	return out, nil
}

func (s *Service) getIssue(ctx context.Context, in *issueInput) (*issueDetailOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.Issue)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("issue must be a UUID")
	}
	rows, err := s.storedIssues(ctx, p.ProjectID, "", "", nil, &id, 1)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, huma.Error404NotFound("issue not found")
	}
	w := s.issueWindow(in.Range)
	if err := s.fillRangeCounts(ctx, p.ProjectID, w, in.Env, rows); err != nil {
		return nil, err
	}
	if err := s.fillSeries(ctx, p.ProjectID, w, in.Env, rows); err != nil {
		return nil, err
	}
	samples, err := s.issueSamples(ctx, p.ProjectID, w, in.Env, rows[0])
	if err != nil {
		return nil, err
	}
	out := &issueDetailOutput{}
	out.Body.IssueSummary = rows[0].IssueSummary
	out.Body.From, out.Body.To = w.from, w.to
	out.Body.BucketSeconds, out.Body.Buckets = int(w.bucket/time.Second), w.buckets()
	out.Body.Samples = samples
	out.Body.Stack = decodeStack(rows[0].stack)
	s.mapSourceMaps(ctx, p.ProjectID, out.Body.Stack, samples)
	if out.Body.Evidence, err = s.performanceEvidence(ctx, p.ProjectID, w, in.Env, rows[0]); err != nil {
		return nil, err
	}
	links, err := extlinks.List(ctx, s.issues, extlinks.IssueTarget(id))
	if err != nil {
		return nil, internalError("list links", err)
	}
	out.Body.Links = linksBody(links).Body.Links
	if out.Body.Incidents, err = s.issueIncidents(ctx, p.ProjectID, rows[0].IssueSummary); err != nil {
		return nil, err
	}
	if err := s.fillCurrentRelease(ctx, p.ProjectID, out); err != nil {
		return nil, err
	}
	if out.Body.Suspect, err = s.suspectOf(ctx, s.issues, p.ProjectID, id); err != nil {
		return nil, err
	}
	return out, nil
}

// issueIncidents are the Incidents the Issue caused or contributed to.
func (s *Service) issueIncidents(ctx context.Context, project uuid.UUID, is IssueSummary) ([]IssueIncident, error) {
	app, err := uuid.Parse(is.AppID)
	if err != nil {
		return nil, internalError("issue app", err)
	}
	rows, err := db.New(s.issues).ListIssueIncidents(ctx, db.ListIssueIncidentsParams{ProjectID: project, AppID: app, Fingerprint: is.Fingerprint})
	if err != nil {
		return nil, internalError("list issue incidents", err)
	}
	out := make([]IssueIncident, 0, len(rows))
	for _, r := range rows {
		role := "related"
		if r.IsCause {
			role = "cause"
		}
		out = append(out, IssueIncident{
			ID: r.ID.String(), Ref: r.Ref, Reference: incidents.Reference(r.Ref), Title: r.Title, State: r.State, Severity: r.Severity,
			StartedAt: r.StartedAt.UTC(), Role: role,
		})
	}
	return out, nil
}

// issueSamples are the latest exception logs of the Issue in the window.
func (s *Service) issueSamples(ctx context.Context, project uuid.UUID, w issueWindow, env string, r issueRow) ([]IssueSample, error) {
	if r.Source == issues.SourceException {
		return s.exceptionSamples(ctx, project, w, env, r)
	}
	// A response Issue shows its example and a performance Issue its evidence, not stack traces.
	return []IssueSample{}, nil
}

func (s *Service) exceptionSamples(ctx context.Context, project uuid.UUID, w issueWindow, env string, r issueRow) ([]IssueSample, error) {
	where, args := tenantFilter(project, env)
	where += " AND app_id = ? AND fingerprint = ? AND fingerprint_version = ? AND timestamp >= ? AND timestamp < ?"
	args = append(args, r.key.app, r.key.fingerprint, r.key.version, w.from, w.to)
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	cur, err := s.ch.Query(qctx, `SELECT timestamp, environment, message, payload, frames, trace_id, release, commit, endpoint_method, endpoint_path, status_code, consumer_id
		FROM api_logs WHERE `+where+` ORDER BY timestamp DESC LIMIT ?`, append(args, issueSamples)...)
	if err != nil {
		return nil, internalError("issue samples", err)
	}
	defer func() { _ = cur.Close() }()
	out := []IssueSample{}
	for cur.Next() {
		var e IssueSample
		var frames string
		if err := cur.Scan(&e.Timestamp, &e.Environment, &e.Message, &e.StackTrace, &frames, &e.TraceID, &e.Release, &e.commit,
			&e.Request.Method, &e.Request.Path, &e.Request.StatusCode, &e.Request.ConsumerID); err != nil {
			return nil, internalError("issue samples", err)
		}
		e.Stack = decodeStack([]byte(frames))
		out = append(out, e)
	}
	if err := cur.Err(); err != nil {
		return nil, internalError("issue samples", err)
	}
	return out, s.sampleRequestIDs(ctx, project, w, r, out)
}

// mapSourceMaps maps the minified frames of the Issue's stack and of its samples
// through the project's uploaded source maps. Only the response is
// changed; stored frames are not.
func (s *Service) mapSourceMaps(ctx context.Context, project uuid.UUID, stack *stacktrace.Stack, samples []IssueSample) {
	if s.ch == nil {
		return
	}
	loader := sourcemaps.NewStore(s.ch)
	sourcemaps.Apply(ctx, loader, project, stack)
	for i := range samples {
		sourcemaps.Apply(ctx, loader, project, samples[i].Stack)
	}
}

// mappedStack reads a log's stored frames and maps them through the project's
// uploaded source maps; nil when the log has none.
func (s *Service) mappedStack(ctx context.Context, project uuid.UUID, frames string) *stacktrace.Stack {
	stack := decodeStack([]byte(frames))
	if stack != nil && s.ch != nil {
		sourcemaps.Apply(ctx, sourcemaps.NewStore(s.ch), project, stack)
	}
	return stack
}

// decodeStack reads stored frames; nil when there are none or they cannot be read.
func decodeStack(raw []byte) *stacktrace.Stack {
	if len(raw) == 0 {
		return nil
	}
	var s stacktrace.Stack
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil
	}
	return &s
}

// sampleRequestIDs fills the request id of each sample from the app's request in the sample's
// trace, so the page can open the request with its headers, bodies, spans and logs. A sample whose
// request is not kept (expired, sampled out, or no trace) keeps an empty id.
func (s *Service) sampleRequestIDs(ctx context.Context, project uuid.UUID, w issueWindow, r issueRow, samples []IssueSample) error {
	traces := []string{}
	for _, e := range samples {
		if e.TraceID != "" && !slices.Contains(traces, e.TraceID) {
			traces = append(traces, e.TraceID)
		}
	}
	if len(traces) == 0 {
		return nil
	}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	// A request starts before the exception it raises is logged: look a minute either side of the window.
	cur, err := s.ch.Query(qctx, `SELECT trace_id, timestamp, span_id, method, path FROM api_requests
		WHERE project_id = ? AND app_id = ? AND trace_id IN ? AND timestamp >= ? AND timestamp < ?`,
		project, r.key.app, traces, w.from.Add(-time.Minute), w.to.Add(time.Minute))
	if err != nil {
		return internalError("issue sample requests", err)
	}
	defer func() { _ = cur.Close() }()
	type req struct {
		id           string
		method, path string
	}
	byTrace := map[string][]req{}
	for cur.Next() {
		var (
			trace, span, method, path string
			at                        time.Time
		)
		if err := cur.Scan(&trace, &at, &span, &method, &path); err != nil {
			return internalError("issue sample requests", err)
		}
		byTrace[trace] = append(byTrace[trace], req{id: requestID{ms: at.UnixMilli(), traceID: trace, spanID: span}.encode(), method: method, path: path})
	}
	if err := cur.Err(); err != nil {
		return internalError("issue sample requests", err)
	}
	for i, e := range samples {
		reqs := byTrace[e.TraceID]
		for _, q := range reqs {
			if q.method == e.Request.Method && q.path == e.Request.Path {
				samples[i].RequestID = q.id
				break
			}
		}
		if samples[i].RequestID == "" && len(reqs) > 0 {
			samples[i].RequestID = reqs[0].id
		}
	}
	return nil
}
