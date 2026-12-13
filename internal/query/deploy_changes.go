package query

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// deployFilter is the WHERE clause (numbered placeholders) of a project's
// Deploys in [from, to), narrowed to an environment and an app when given. It
// returns nil args when app is not a UUID.
func deployFilter(project uuid.UUID, env, app string, from, to time.Time) (string, []any) {
	where := "project_id = $1 AND " + deployedAtExpr + " >= $2 AND " + deployedAtExpr + " < $3"
	args := []any{project, from, to}
	if env != "" {
		args = append(args, env)
		where += " AND environment = $" + strconv.Itoa(len(args))
	}
	if app != "" {
		id, err := uuid.Parse(app)
		if err != nil {
			return "", nil
		}
		args = append(args, id)
		where += " AND app_id = $" + strconv.Itoa(len(args))
	}
	return where, args
}

// impactWindow is how much traffic on each side of a deploy the Changes view
// compares.
const impactWindow = time.Hour

// The -If variant of the shared quantile merge, so one scan yields both sides.
const quantilesIf = "quantilesTDigestMergeIf(0.5, 0.75, 0.9, 0.95, 0.99)(latency, %s)"

// deployedAtExpr is when a Deploy happened: the exact time a report gave, else
// when its Release was first seen.
const deployedAtExpr = "COALESCE(reported_at, first_seen)"

// deployColumns are the columns of a Deploy that DeployChange scans, in order.
const deployColumns = "to_hex(id), " + deployedAtExpr + ", release, commit, environment, url, app_id, first_seen, last_seen, source, COALESCE(to_hex(previous_id), ''), rollback"

// WithDeploys enables the deploy operations over the Postgres pool, where
// inferred and reported Deploys live (ADR 0019); without it they answer 503.
func (s *Service) WithDeploys(pool db.DBTX) *Service {
	s.deployStore = pool
	return s
}

func (s *Service) deployPool() (db.DBTX, error) {
	if s.deployStore == nil {
		return nil, huma.Error503ServiceUnavailable("deploys unavailable")
	}
	return s.deployStore, nil
}

// scanDeploy reads the deployColumns of one row, then any extra columns.
func scanDeploy(row pgx.Row, d *DeployChange, app *uuid.UUID, extra ...any) error {
	if err := row.Scan(append([]any{&d.ID, &d.DeployedAt, &d.Release, &d.Commit, &d.Environment, &d.URL, app, &d.FirstSeen, &d.LastSeen, &d.Source, &d.PreviousID, &d.Rollback}, extra...)...); err != nil {
		return err
	}
	if *app != uuid.Nil {
		d.AppID = app.String()
	}
	return nil
}

// registerDeployChanges mounts GET /api/v1/deploys/changes: the most recent
// deploys, each with its error rate and p95 in the hour before and after.
func registerDeployChanges(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-deploy-changes",
		Method:      http.MethodGet,
		Path:        "/api/v1/deploys/changes",
		Summary:     "Deploys with error rate and p95 one hour before and after each",
		Description: "The most recent deploys of the range, newest first, each with requests, error rate and p95 of its app " +
			"(or the project for a project-wide deploy) in the hour before and the hour after the deploy's minute, to spot " +
			"releases that changed behaviour. app narrows to one app's deploys; offset pages through them and total counts every " +
			"deploy that matches." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.deployChanges)
}

// DeployChangesInput is RangeInput plus a cap on the deploys compared (each
// costs one rollup read).
type DeployChangesInput struct {
	RangeInput
	App    string `query:"app" format:"uuid" doc:"App id; empty means the deploys of every app, project-wide ones included. An app of another project matches nothing."`
	Limit  int    `query:"limit" minimum:"1" maximum:"50" default:"25" doc:"Most recent deploys to compare."`
	Offset int    `query:"offset" minimum:"0" maximum:"10000" default:"0" doc:"Deploys to skip, newest first, for paging; past the end answers no deploys and the same total."`
}

// SideStats is the traffic of one side of a deploy. It is exported because
// Huma leaves the fields of an embedded unexported struct out of the schema.
type SideStats struct {
	Requests  uint64  `json:"requests" doc:"Requests in the window."`
	ErrorRate float64 `json:"error_rate" doc:"(client_errors + server_errors) / requests; 0 without requests."`
	P95Ms     float64 `json:"p95_ms" doc:"0 without requests."`
}

// DeployChange is a deploy with the traffic before and after it; exported
// for the same reason as SideStats.
type DeployChange struct {
	ID           string    `json:"id" doc:"The deploy's id, for GET /api/v1/deploys/{id}."`
	DeployedAt   time.Time `json:"deployed_at" doc:"When the deploy happened: the reported time when a report merged into it, else when its release was first seen."`
	FirstSeen    time.Time `json:"first_seen" doc:"When requests of the release and commit were first seen."`
	LastSeen     time.Time `json:"last_seen" doc:"When requests of the release and commit were last seen."`
	Source       string    `json:"source" enum:"inferred,reported,both" doc:"inferred from requests, reported to POST /v1/deploys, or both."`
	PreviousID   string    `json:"previous_id,omitempty" doc:"The deploy first seen right before this one of the same app and environment; absent for the first."`
	Rollback     bool      `json:"rollback" doc:"A release that served before, was replaced and was absent for 10 minutes, serving again."`
	Release      string    `json:"release" doc:"Release name or version that was deployed."`
	Commit       string    `json:"commit" doc:"Commit that was deployed; empty when not reported."`
	Environment  string    `json:"environment" doc:"Environment deployed to."`
	URL          string    `json:"url" doc:"Link to the release or CI run; empty when not reported."`
	AppID        string    `json:"app_id" doc:"The deployed app; empty for a project-wide deploy."`
	Before       SideStats `json:"before" doc:"The hour before the deploy's minute."`
	After        SideStats `json:"after" doc:"The hour after the deploy's minute; the minute itself is in neither side."`
	AfterPartial bool      `json:"after_partial" doc:"The after window is still open and covers less than an hour so far."`
}

type deployChangesOutput struct {
	Body struct {
		WindowMinutes int            `json:"window_minutes" doc:"Length of the before and after windows, in minutes."`
		Total         int            `json:"total" doc:"Deploys of the range matching env and app, on every page."`
		Deploys       []DeployChange `json:"deploys" doc:"Deploys of the range, newest first, with traffic before and after each."`
	}
}

// impactSides splits the traffic around a deploy at t: before is
// [from, minute), after is [afterFrom, to), where minute is the deploy's own
// minute (mixed traffic, left out). to is clipped to the end of now's minute,
// and partial reports that clip.
func impactSides(t, now time.Time) (from, minute, afterFrom, to time.Time, partial bool) {
	minute = t.UTC().Truncate(time.Minute)
	from = minute.Add(-impactWindow)
	afterFrom = minute.Add(time.Minute)
	to = afterFrom.Add(impactWindow)
	if limit := now.UTC().Truncate(time.Minute).Add(time.Minute); to.After(limit) {
		to, partial = limit, true
	}
	return from, minute, afterFrom, to, partial
}

func (s *Service) deployChanges(ctx context.Context, in *DeployChangesInput) (*deployChangesOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveWindow(in.Range, s.now())
	if err != nil {
		return nil, err
	}
	limit := in.Limit
	if limit <= 0 || limit > 50 {
		limit = 25
	}
	offset := max(in.Offset, 0)
	pool, err := s.deployPool()
	if err != nil {
		return nil, err
	}
	where, args := deployFilter(p.ProjectID, in.Env, in.App, w.from, w.to)
	if args == nil {
		return nil, huma.Error422UnprocessableEntity("app must be a UUID")
	}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	var total int
	if err := pool.QueryRow(qctx, `SELECT count(*) FROM deploys WHERE `+where, args...).Scan(&total); err != nil {
		return nil, internalError("deploy changes", err)
	}
	rows, err := pool.Query(qctx, `SELECT `+deployColumns+` FROM deploys WHERE `+where+`
		ORDER BY `+deployedAtExpr+` DESC, id DESC LIMIT $`+strconv.Itoa(len(args)+1)+` OFFSET $`+strconv.Itoa(len(args)+2), append(args, limit, offset)...)
	if err != nil {
		return nil, internalError("deploy changes", err)
	}
	defer rows.Close()
	list := []DeployChange{}
	for rows.Next() {
		var (
			d   DeployChange
			app uuid.UUID
		)
		if err := scanDeploy(rows, &d, &app); err != nil {
			return nil, internalError("deploy changes", err)
		}
		list = append(list, d)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("deploy changes", err)
	}
	rows.Close()

	now := s.now()
	for i := range list {
		if err := s.fillImpact(qctx, p.ProjectID, &list[i], now); err != nil {
			return nil, err
		}
	}
	out := &deployChangesOutput{}
	out.Body.WindowMinutes = int(impactWindow.Minutes())
	out.Body.Total = total
	out.Body.Deploys = list
	return out, nil
}

// fillImpact reads the per-minute rollup around one deploy, in the deploy's
// environment and, unless it is project-wide, its app.
func (s *Service) fillImpact(ctx context.Context, project uuid.UUID, d *DeployChange, now time.Time) error {
	from, minute, afterFrom, to, partial := impactSides(d.DeployedAt, now)
	d.AfterPartial = partial
	where, args := tenantFilter(project, d.Environment)
	if d.AppID != "" {
		where += " AND app_id = ?"
		args = append(args, uuid.MustParse(d.AppID))
	}
	var (
		before, beforeErrs, after, afterErrs uint64
		qBefore, qAfter                      []float32
	)
	err := s.ch.QueryRow(ctx, fmt.Sprintf(`
		SELECT
			sumIf(requests, bucket < ?), sumIf(client_errors + server_errors, bucket < ?), %s,
			sumIf(requests, bucket >= ?), sumIf(client_errors + server_errors, bucket >= ?), %s
		FROM api_requests_1m WHERE %s AND bucket >= ? AND bucket < ? AND bucket != ?`,
		fmt.Sprintf(quantilesIf, "bucket < ?"), fmt.Sprintf(quantilesIf, "bucket >= ?"), where),
		append([]any{minute, minute, minute, afterFrom, afterFrom, afterFrom}, append(args, from, to, minute)...)...,
	).Scan(&before, &beforeErrs, &qBefore, &after, &afterErrs, &qAfter)
	if err != nil {
		return internalError("deploy impact", err)
	}
	d.Before = sideOf(before, beforeErrs, qBefore)
	d.After = sideOf(after, afterErrs, qAfter)
	return nil
}

func sideOf(requests, errs uint64, q []float32) SideStats {
	s := SideStats{Requests: requests}
	if requests > 0 {
		s.ErrorRate = float64(errs) / float64(requests)
		s.P95Ms = quantile(q, 3)
	}
	return s
}
