package query

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/issues"
)

// Issues know releases (ADR 0026): an Issue's first and last release, how it
// was resolved (now, in the next release, in a release, in a commit), and a
// release's Issues: new in it, regressed in it, resolved in it, and every
// Issue it raised. internal/features/issues keeps the columns; the release order is
// the project's (time or semver).

const maxReleaseIssueCandidates = 1000

// fillReleaseIDs sets the release id of every version rows name, so the UI
// can link to the release.
func fillReleaseIDs(ctx context.Context, pool db.DBTX, project uuid.UUID, rows []issueRow) error {
	var apps []uuid.UUID
	var versions []string
	for _, r := range rows {
		app, err := uuid.Parse(r.AppID)
		if err != nil {
			continue
		}
		for _, v := range []*string{r.FirstRelease, r.LastRelease, r.ResolvedInRelease, r.RegressedInRelease} {
			if v != nil {
				apps, versions = append(apps, app), append(versions, *v)
			}
		}
	}
	if len(versions) == 0 {
		return nil
	}
	cur, err := pool.Query(ctx, `
		SELECT r.app_id, r.version, r.id FROM releases r
		JOIN unnest($2::uuid[], $3::text[]) AS w(app_id, version) ON w.app_id = r.app_id AND w.version = r.version
		WHERE r.project_id = $1`, project, apps, versions)
	if err != nil {
		return internalError("issue releases", err)
	}
	defer cur.Close()
	type key struct {
		app     string
		version string
	}
	ids := map[key]string{}
	for cur.Next() {
		var app, id uuid.UUID
		var version string
		if err := cur.Scan(&app, &version, &id); err != nil {
			return internalError("issue releases", err)
		}
		ids[key{app.String(), version}] = id.String()
	}
	if err := cur.Err(); err != nil {
		return internalError("issue releases", err)
	}
	for i := range rows {
		r := &rows[i]
		for _, v := range []*string{r.FirstRelease, r.LastRelease, r.ResolvedInRelease, r.RegressedInRelease} {
			if v == nil {
				continue
			}
			if id, ok := ids[key{r.AppID, *v}]; ok {
				r.ReleaseIDs[*v] = id
			}
		}
	}
	return nil
}

// fillCurrentRelease sets the app's latest release and the project's release
// ordering on an Issue's detail, for the resolve menu.
func (s *Service) fillCurrentRelease(ctx context.Context, project uuid.UUID, out *issueDetailOutput) error {
	app, err := uuid.Parse(out.Body.AppID)
	if err != nil {
		return internalError("issue app", err)
	}
	o, err := issues.AppOrder(ctx, s.issues, project, app)
	if err != nil {
		return internalError("issue releases", err)
	}
	out.Body.ReleaseOrdering = o.Ordering()
	if v := o.Newest(); v != "" {
		out.Body.CurrentRelease = &v
		var id uuid.UUID
		err := s.issues.QueryRow(ctx, `SELECT id FROM releases WHERE project_id = $1 AND app_id = $2 AND version = $3`, project, app, v).Scan(&id)
		if err != nil {
			return internalError("issue current release", err)
		}
		idText := id.String()
		out.Body.CurrentReleaseID = &idText
	}
	return nil
}

// resolutionOf validates the resolution of a status change and finds its
// release: what set-issue-status stores in resolution, resolved_in_release
// and resolved_in_commit.
func resolutionOf(ctx context.Context, q db.DBTX, project, app uuid.UUID, status, resolution, release, commit string) (string, string, string, error) {
	release, commit = strings.TrimSpace(release), strings.TrimSpace(commit)
	if status != "resolved" {
		if resolution != "" || release != "" || commit != "" {
			return "", "", "", huma.Error422UnprocessableEntity("resolution, release and commit apply only when status is resolved")
		}
		return issues.ResolutionNone, "", "", nil
	}
	resolution = cmp.Or(resolution, issues.ResolutionNow)
	if release != "" && resolution != issues.ResolutionInRelease {
		return "", "", "", huma.Error422UnprocessableEntity("release applies only to the in_release resolution")
	}
	if commit != "" && resolution != issues.ResolutionInCommit {
		return "", "", "", huma.Error422UnprocessableEntity("commit applies only to the in_commit resolution")
	}
	switch resolution {
	case issues.ResolutionNow:
		return resolution, "", "", nil
	case issues.ResolutionNextRelease:
		// The release it is resolved after is the app's latest now; with none
		// yet, any release brings it back.
		latest, err := issues.LatestRelease(ctx, q, project, app)
		if err != nil {
			return "", "", "", internalError("latest release", err)
		}
		return resolution, latest, "", nil
	case issues.ResolutionInRelease:
		o, err := issues.AppOrder(ctx, q, project, app)
		if err != nil {
			return "", "", "", internalError("app releases", err)
		}
		if release == "" {
			if release = o.Newest(); release == "" {
				return "", "", "", huma.Error422UnprocessableEntity("this app has no releases yet; resolve now or in the next release")
			}
		} else if !o.Known(release) {
			return "", "", "", huma.Error422UnprocessableEntity(fmt.Sprintf("%s is not a release of this app", release))
		}
		return resolution, release, "", nil
	case issues.ResolutionInCommit:
		if commit == "" {
			return "", "", "", huma.Error422UnprocessableEntity("the in_commit resolution needs a commit")
		}
		sha, ok := issues.NormalizeCommit(commit)
		if !ok {
			return "", "", "", huma.Error422UnprocessableEntity("commit must be a commit sha: 4 to 64 hex digits")
		}
		// A release that already holds the commit resolves it now; otherwise
		// the upkeep job sets it when one is seen.
		shipped, err := issues.ReleaseWithCommit(ctx, q, project, app, sha)
		if err != nil {
			return "", "", "", internalError("release with commit", err)
		}
		return resolution, shipped, sha, nil
	}
	return "", "", "", huma.Error422UnprocessableEntity("resolution must be one of now, next_release, in_release, in_commit")
}

func (s *Service) setIssueStatus(ctx context.Context, in *setIssueStatusInput) (*issueStatusOutput, error) {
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
	var app uuid.UUID
	if err := pool.QueryRow(ctx, `SELECT app_id FROM issues WHERE id = $1 AND project_id = $2`, id, t.ProjectID).Scan(&app); errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("issue not found")
	} else if err != nil {
		return nil, internalError("set issue status", err)
	}
	b := in.Body
	resolution, release, commit, err := resolutionOf(ctx, pool, t.ProjectID, app, b.Status, b.Resolution, b.Release, b.Commit)
	if err != nil {
		return nil, err
	}
	status, now := b.Status, s.now().UTC()
	// Moving to a new status, or resolving a resolved Issue another way,
	// stamps who and when and clears the other status's history and the
	// Regression flag.
	_, err = pool.Exec(ctx, `
		UPDATE issues SET status = $3,
			resolved_at = CASE WHEN $3 = 'resolved' THEN $4::timestamptz END,
			resolved_by = CASE WHEN $3 = 'resolved' THEN $5::uuid END,
			resolved_by_system = false,
			ignored_at = CASE WHEN $3 = 'ignored' THEN $4::timestamptz END,
			ignored_by = CASE WHEN $3 = 'ignored' THEN $5::uuid END,
			resolution = $6, resolved_in_release = NULLIF($7, ''), resolved_in_commit = NULLIF($8, ''),
			regressed = false, regressed_at = NULL, regressed_in_release = NULL, updated_at = now()
		WHERE id = $1 AND project_id = $2 AND (status <> $3 OR ($3 = 'resolved' AND
			(resolution, COALESCE(resolved_in_release, ''), COALESCE(resolved_in_commit, '')) IS DISTINCT FROM ($6::text, $7::text, $8::text)))`,
		id, t.ProjectID, status, now, user, resolution, release, commit)
	if err != nil {
		return nil, internalError("set issue status", err)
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

// ------------------------------------------------------- release issues

type releaseIssuesInput struct {
	ReleaseIDInput
	Environment string `query:"environment" maxLength:"64" doc:"Count occurrences, and list all, in this environment only; empty: every environment. new, regressed and resolved do not depend on it."`
	Kind        string `query:"kind" enum:"new,regressed,resolved,all" default:"all" doc:"new: first seen in this release. regressed: brought back by an occurrence in it. resolved: resolved in it (in_release, a commit it shipped, or the next release after the one before it). all: every Issue with occurrences in it."`
	Limit       int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor      string `query:"cursor" maxLength:"16" doc:"next_cursor of the previous page."`
}

// ReleaseIssueCounts are the Issues of a release by kind.
type ReleaseIssueCounts struct {
	New       int `json:"new" doc:"Issues first seen in this release."`
	Regressed int `json:"regressed" doc:"Issues an occurrence in this release brought back."`
	Resolved  int `json:"resolved" doc:"Issues resolved in this release."`
	All       int `json:"all" doc:"Issues with occurrences in this release (in environment when set)."`
}

// ReleaseIssue is one Issue of a release.
type ReleaseIssue struct {
	ID           string    `json:"id" format:"uuid"`
	Title        string    `json:"title"`
	Culprit      string    `json:"culprit"`
	Source       string    `json:"source" enum:"exception,response,performance"`
	Status       string    `json:"status" enum:"unresolved,resolved,ignored"`
	Regressed    bool      `json:"regressed" doc:"True while the Issue is regressed."`
	FirstSeen    time.Time `json:"first_seen"`
	LastSeen     time.Time `json:"last_seen"`
	FirstRelease *string   `json:"first_release" required:"true" nullable:"true"`
	LastRelease  *string   `json:"last_release" required:"true" nullable:"true"`
	Occurrences  uint64    `json:"occurrences" doc:"Occurrences in this release (in environment when set), over the 90 days the release rollups keep."`
}

type releaseIssuesOutput struct {
	Body struct {
		Counts     ReleaseIssueCounts `json:"counts"`
		Issues     []ReleaseIssue     `json:"issues" doc:"The Issues of kind, most occurrences first."`
		NextCursor string             `json:"next_cursor" doc:"Pass as cursor for the next page; empty on the last page."`
	}
}

func registerReleaseIssues(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-release-issues", Method: http.MethodGet, Path: "/api/v1/releases/{id}/issues", Summary: "The Issues of a release",
		Description: "The Issues new in the release (first seen in it), regressed in it, resolved in it, or all with occurrences in it, " +
			"with the count of each kind and each Issue's occurrences in the release (in environment when set). An unknown release, " +
			"or another project's, answers 404." + readAccess,
		Tags: []string{"Dashboard"}, Security: security,
	}, s.releaseIssues)
}

type releaseIssueRow struct {
	ReleaseIssue
	isNew, isRegressed, isResolved, isSeen bool
}

func (s *Service) releaseIssues(ctx context.Context, in *releaseIssuesInput) (*releaseIssuesOutput, error) {
	rc, _, err := s.loadRelease(ctx, &releaseInput{ProjectInput: in.ProjectInput, ID: in.ID, Environment: in.Environment})
	if err != nil {
		return nil, err
	}
	offset := 0
	if in.Cursor != "" {
		if offset, err = strconv.Atoi(in.Cursor); err != nil || offset < 0 {
			return nil, huma.Error422UnprocessableEntity("invalid cursor; pass next_cursor of the previous page")
		}
	}
	limit := in.Limit
	if limit <= 0 || limit > maxReleasePage {
		limit = 50
	}
	version := rc.row.Version

	// Occurrences per Fingerprint in the release, from the release rollup.
	where, args := releaseFilter(rc.project, rc.row.AppID, in.Environment, version)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	cur, err := s.ch.Query(qctx, `
		SELECT app_id, fingerprint_version, fingerprint, sum(occurrences) AS n FROM api_release_errors_1m
		WHERE `+where+` AND source IN ('exception', 'response')
		GROUP BY app_id, fingerprint_version, fingerprint ORDER BY n DESC LIMIT ?`, append(args, maxReleaseIssueCandidates)...)
	if err != nil {
		return nil, internalError("release issue occurrences", err)
	}
	var apps []uuid.UUID
	var fpVersions []int16
	var fps []string
	occurrences := map[issueKey]uint64{}
	for cur.Next() {
		var k issueKey
		var n uint64
		if err := cur.Scan(&k.app, &k.version, &k.fingerprint, &n); err != nil {
			_ = cur.Close()
			return nil, internalError("release issue occurrences", err)
		}
		occurrences[k] = n
		apps, fpVersions, fps = append(apps, k.app), append(fpVersions, int16(k.version)), append(fps, k.fingerprint)
	}
	_ = cur.Close()
	if err := cur.Err(); err != nil {
		return nil, internalError("release issue occurrences", err)
	}

	// An Issue resolved in the next release after the one before this one is
	// resolved in this one.
	before := ""
	if rc.row.AppID != nil {
		o, err := issues.AppOrder(ctx, s.releases, rc.project, *rc.row.AppID)
		if err != nil {
			return nil, internalError("release order", err)
		}
		before = o.Before(version)
	}
	pg, err := s.releases.Query(ctx, `
		WITH seen AS (SELECT * FROM unnest($3::uuid[], $4::int2[], $5::text[]) AS s(app_id, fingerprint_version, fingerprint))
		SELECT i.id, i.app_id, i.fingerprint_version, i.fingerprint, i.title, i.culprit, i.source, i.status, i.regressed,
			i.first_seen, i.last_seen, i.first_release, i.last_release,
			COALESCE(i.first_release = $6, false),
			COALESCE(i.regressed_in_release = $6, false),
			COALESCE((i.resolution IN ('in_release', 'in_commit') AND i.resolved_in_release = $6)
				OR (i.resolution = 'next_release' AND $7 <> '' AND i.resolved_in_release = $7), false),
			EXISTS (SELECT 1 FROM seen WHERE seen.app_id = i.app_id AND seen.fingerprint_version = i.fingerprint_version AND seen.fingerprint = i.fingerprint)
		FROM issues i
		WHERE i.project_id = $1 AND ($2::uuid IS NULL OR i.app_id = $2)
		  AND (i.first_release = $6 OR i.regressed_in_release = $6
		       OR (i.resolution IN ('in_release', 'in_commit') AND i.resolved_in_release = $6)
		       OR (i.resolution = 'next_release' AND $7 <> '' AND i.resolved_in_release = $7)
		       OR (i.app_id, i.fingerprint_version, i.fingerprint) IN (SELECT app_id, fingerprint_version, fingerprint FROM seen))`,
		rc.project, rc.row.AppID, apps, fpVersions, fps, version, before)
	if err != nil {
		return nil, internalError("release issues", err)
	}
	defer pg.Close()
	var rows []releaseIssueRow
	for pg.Next() {
		var r releaseIssueRow
		var id uuid.UUID
		var k issueKey
		var fpVersion int16
		if err := pg.Scan(&id, &k.app, &fpVersion, &k.fingerprint, &r.Title, &r.Culprit, &r.Source, &r.Status, &r.Regressed,
			&r.FirstSeen, &r.LastSeen, &r.FirstRelease, &r.LastRelease, &r.isNew, &r.isRegressed, &r.isResolved, &r.isSeen); err != nil {
			return nil, internalError("release issues", err)
		}
		k.version = uint8(fpVersion)
		r.ID, r.FirstSeen, r.LastSeen = id.String(), r.FirstSeen.UTC(), r.LastSeen.UTC()
		r.Occurrences = occurrences[k]
		rows = append(rows, r)
	}
	if err := pg.Err(); err != nil {
		return nil, internalError("release issues", err)
	}

	out := &releaseIssuesOutput{}
	b := &out.Body
	b.Issues = []ReleaseIssue{}
	var picked []releaseIssueRow
	for _, r := range rows {
		if r.isNew {
			b.Counts.New++
		}
		if r.isRegressed {
			b.Counts.Regressed++
		}
		if r.isResolved {
			b.Counts.Resolved++
		}
		if r.isSeen {
			b.Counts.All++
		}
		switch cmp.Or(in.Kind, "all") {
		case "new":
			if !r.isNew {
				continue
			}
		case "regressed":
			if !r.isRegressed {
				continue
			}
		case "resolved":
			if !r.isResolved {
				continue
			}
		default:
			if !r.isSeen {
				continue
			}
		}
		picked = append(picked, r)
	}
	slices.SortFunc(picked, func(a, b releaseIssueRow) int {
		if c := cmp.Compare(b.Occurrences, a.Occurrences); c != 0 {
			return c
		}
		if c := b.LastSeen.Compare(a.LastSeen); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	if offset < len(picked) {
		page := picked[offset:]
		if len(page) > limit {
			page = page[:limit]
			b.NextCursor = strconv.Itoa(offset + limit)
		}
		for _, r := range page {
			b.Issues = append(b.Issues, r.ReleaseIssue)
		}
	}
	return out, nil
}
