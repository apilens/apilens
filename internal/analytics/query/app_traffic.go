package query

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/platform/server"
)

// AppTrafficPath is the path of the Apps overview read: every app of the project at once.
const AppTrafficPath = server.APIPrefix + "/traffic/apps"

// AppHeartbeatStore is the control-plane read the Apps overview takes the reporting state from;
// *db.Queries satisfies it. Without it the apps answer without reporting.
type AppHeartbeatStore interface {
	ListProjectAppHeartbeats(ctx context.Context, arg db.ListProjectAppHeartbeatsParams) ([]db.ListProjectAppHeartbeatsRow, error)
}

// sdkVersionWindow is how far back from an app's last heartbeat the overview lists SDK versions:
// versions no instance ran in the day before it are history.
const sdkVersionWindow = 24 * time.Hour

// environmentWindow is how long after its last heartbeat an environment is still listed: an
// environment used once (a laptop's "development") drops out instead of reading "not reporting"
// forever. An app's newest environment always stays, so a stopped app still says where it ran.
const environmentWindow = 7 * 24 * time.Hour

// recentEnvironment reports whether an environment last seen at seen is still listed, the app's
// newest heartbeat being newest.
func recentEnvironment(now, seen, newest time.Time) bool {
	return !seen.Before(now.Add(-environmentWindow)) || !seen.Before(newest)
}

type appTrafficInput struct {
	RangeInput
	WindowInput
}

// AppTrafficPoint is one bucket of an app's sparkline.
type AppTrafficPoint struct {
	TS           time.Time `json:"ts" doc:"Start of the bucket."`
	Requests     uint64    `json:"requests" doc:"Requests in the bucket."`
	ClientErrors uint64    `json:"client_errors" doc:"4xx responses in the bucket, expected status codes left out."`
	ServerErrors uint64    `json:"server_errors" doc:"5xx responses in the bucket, expected status codes left out."`
}

// AppTrafficTotals are an app's totals over the window just before the range, the baseline of
// the comparison.
type AppTrafficTotals struct {
	Requests     uint64  `json:"requests" doc:"Requests in the window."`
	ClientErrors uint64  `json:"client_errors" doc:"4xx responses, expected status codes left out."`
	ServerErrors uint64  `json:"server_errors" doc:"5xx responses, expected status codes left out."`
	ErrorRate    float64 `json:"error_rate" doc:"(client_errors + server_errors) / requests"`
	P95Ms        float64 `json:"p95_ms" doc:"95th percentile response time, in milliseconds."`
}

// AppEnvironmentReporting is whether an app's SDKs report from one environment.
type AppEnvironmentReporting struct {
	Environment string    `json:"environment" doc:"Environment name the heartbeats reported."`
	Status      string    `json:"status" enum:"reporting,stale,silent" doc:"reporting when a heartbeat arrived in the last 2 minutes, stale in the last hour, silent when older."`
	LastSeenAt  time.Time `json:"last_seen_at" doc:"Time of the last heartbeat in the environment."`
}

// AppRunningRelease is a release an app's live instances run in one environment.
type AppRunningRelease struct {
	Environment   string `json:"environment" doc:"Environment name the heartbeats reported."`
	Release       string `json:"release" doc:"The release (app version) the instances sent; empty when they sent none."`
	LiveInstances int    `json:"live_instances" doc:"Instances running this release that sent a heartbeat in the last 2 minutes."`
}

// AppIngestToday is how much of an app's data did not arrive today (UTC): records the ingest
// edge refused and records its SDKs dropped before sending.
type AppIngestToday struct {
	Accepted   int64  `json:"accepted" doc:"Records stored today."`
	Rejected   int64  `json:"rejected" doc:"Records refused today for any reason, inbound filters (filtered) and retried batches included; see rejected_by_reason."`
	Filtered   int64  `json:"filtered" doc:"The part of rejected the project's inbound filters dropped on purpose (health checks, bots, ...): not a problem to fix."`
	// RejectedByReason splits rejected; empty when the counter store keeps no reasons.
	RejectedByReason []RejectedRecords `json:"rejected_by_reason" doc:"rejected split by reason (records_per_minute, bytes_per_day, key_records_per_minute, invalid, storage_unavailable, filtered_*, an app or environment refusal code), most records first. A batch the SDK retries counts once per attempt."`
	SDKDropped int64  `json:"sdk_dropped" doc:"Records the app's SDKs dropped today before sending, every signal and reason."`
	DropReason string `json:"drop_reason" doc:"The reason behind most of sdk_dropped, as the SDKs name it (queue_full, retries_exhausted, ...); empty without drops."`
}

// AppReporting is whether an app's SDKs are reporting, as get-app-status says it, without the
// instances.
type AppReporting struct {
	Status        string                    `json:"status" enum:"reporting,stale,silent,never" doc:"reporting when any instance sent a heartbeat in the last 2 minutes, stale in the last hour, silent when the last one is older, never when none arrived."`
	LastSeenAt    *time.Time                `json:"last_seen_at" required:"true" nullable:"true" doc:"Time of the last heartbeat; null when none arrived."`
	Environments  []AppEnvironmentReporting `json:"environments" doc:"Reporting state per environment, by name; an environment silent for over 7 days is left out unless it is the app's newest."`
	SDKs          []AppSDK                  `json:"sdks" doc:"SDKs the app's instances ran in the day before its last heartbeat, by name; outdated_instances counts the live instances that run an outdated version."`
	LiveInstances int                       `json:"live_instances" doc:"Running instances that sent a heartbeat in the last 2 minutes."`
	Releases      []AppRunningRelease       `json:"releases" doc:"Releases the live instances run, per environment, by environment then release; empty when no instance is live."`
}

// AppTraffic is one app of the Apps overview.
type AppTraffic struct {
	AppID                string            `json:"app_id" format:"uuid" doc:"The app's id."`
	Slug                 string            `json:"slug" doc:"The app's slug, the name SDKs send."`
	Name                 string            `json:"name" doc:"The app's display name."`
	Requests             uint64            `json:"requests" doc:"Requests in the range."`
	ClientErrors         uint64            `json:"client_errors" doc:"4xx responses, expected status codes of each endpoint left out."`
	ServerErrors         uint64            `json:"server_errors" doc:"5xx responses, expected status codes of each endpoint left out."`
	ErrorRate            float64           `json:"error_rate" doc:"(client_errors + server_errors) / requests; 0 without requests."`
	P50Ms                float64           `json:"p50_ms" doc:"Median response time, in milliseconds."`
	P95Ms                float64           `json:"p95_ms" doc:"95th percentile response time, in milliseconds."`
	P99Ms                float64           `json:"p99_ms" doc:"99th percentile response time, in milliseconds."`
	RequestsPerMinute    float64           `json:"requests_per_minute" doc:"requests / minutes of the active span, as get-traffic-summary."`
	Apdex                *float64          `json:"apdex" required:"true" nullable:"true" doc:"Apdex score from 0 to 1, as get-traffic-summary; null without requests."`
	Previous             *AppTrafficTotals `json:"previous,omitempty" doc:"The same totals over the window of the same length just before the range; left out when the app had no requests then."`
	Points               []AppTrafficPoint `json:"points" doc:"Requests and errors per bucket of the range (bucket_seconds wide), oldest first, zero-filled."`
	Reporting            *AppReporting     `json:"reporting,omitempty" doc:"Whether the app's SDKs are reporting; left out when heartbeats cannot be read."`
	OpenIncidentSeverity *string           `json:"open_incident_severity" required:"true" nullable:"true" enum:"critical,high,medium,low" doc:"The worst Severity of the app's open or acknowledged Incidents (in env when given, else in every environment); null without one, or when Incidents cannot be read."`
	IngestToday          *AppIngestToday   `json:"ingest_today,omitempty" doc:"Today's (UTC) refused and SDK-dropped records of the app, every environment; left out when the counter store is not configured."`
}

type appTrafficOutput struct {
	Body struct {
		Range         string       `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d."`
		From          time.Time    `json:"from" doc:"Start of the range (inclusive, bucket-aligned)."`
		To            time.Time    `json:"to" doc:"End of the range (exclusive, bucket-aligned)."`
		BucketSeconds int          `json:"bucket_seconds" doc:"Width of each point of the sparklines, in seconds."`
		Apps          []AppTraffic `json:"apps" doc:"Every active app of the project, by slug, apps without requests included with zeros."`
	}
}

func registerAppTraffic(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-app-traffic",
		Method:      http.MethodGet,
		Path:        AppTrafficPath,
		Summary:     "Every app's traffic, health and reporting state",
		Description: "The Apps overview in one read: per active app of the project, the range's requests, 4xx and 5xx (expected status " +
			"codes left out), latency percentiles, requests per minute and Apdex, the same totals over the window before, a sparkline " +
			"of requests and errors, and whether its SDKs are reporting (as get-app-status, without the instances). Endpoints excluded " +
			"from metrics are left out; env narrows to one environment, from and to replace the range." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.appTraffic)
}

// appKeyExpr groups expected errors and Apdex by app.
const appKeyExpr = "toString(app_id)"

func (s *Service) appTraffic(ctx context.Context, in *appTrafficInput) (*appTrafficOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	now := s.now()
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, now)
	if err != nil {
		return nil, err
	}
	apps, err := s.catalog.ListProjectApps(ctx, p.ProjectID)
	if err != nil {
		return nil, internalError("app lookup", err)
	}
	rules, err := s.endpointRules(ctx, p.ProjectID)
	if err != nil {
		return nil, err
	}
	thresholds, err := s.apdexThresholds(ctx, p.ProjectID)
	if err != nil {
		return nil, err
	}
	tenant, targs := tenantFilter(p.ProjectID, in.Env)
	where, args := rules.withoutExcluded(tenant, targs)

	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	cur, err := s.appTotals(qctx, rules, tenant, targs, where, args, w)
	if err != nil {
		return nil, err
	}
	prev, err := s.appTotals(qctx, rules, tenant, targs, where, args, w.previous())
	if err != nil {
		return nil, err
	}
	apdex, err := s.apdex(qctx, thresholds, where+" AND timestamp >= ? AND timestamp < ?", append(append([]any{}, args...), w.from, w.to), appKeyExpr)
	if err != nil {
		return nil, err
	}
	cw := chartWindow(w)
	series, err := s.appSeries(qctx, rules, tenant, targs, where, args, cw)
	if err != nil {
		return nil, err
	}
	var reporting map[uuid.UUID]*AppReporting
	if store, ok := s.catalog.(AppHeartbeatStore); ok {
		rows, err := store.ListProjectAppHeartbeats(ctx, db.ListProjectAppHeartbeatsParams{ProjectID: p.ProjectID, LiveAfter: now.Add(-ReportingWindow)})
		if err != nil {
			return nil, internalError("app heartbeats", err)
		}
		reporting = appReportings(rows, now.UTC())
	}

	openSeverity, err := s.openIncidentSeverities(ctx, p.ProjectID, in.Env)
	if err != nil {
		return nil, err
	}

	out := &appTrafficOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.BucketSeconds = w.name, w.from, w.to, int(cw.bucket.Seconds())
	b.Apps = make([]AppTraffic, 0, len(apps))
	for _, a := range apps {
		key := a.ID.String()
		t := cur[key]
		row := AppTraffic{
			AppID: key, Slug: a.Slug, Name: a.Name,
			Requests: t.Requests, ClientErrors: t.ClientErrors, ServerErrors: t.ServerErrors, ErrorRate: t.ErrorRate,
			P50Ms: t.P50Ms, P95Ms: t.P95Ms, P99Ms: t.P99Ms,
			RequestsPerMinute: perMinute(t.Requests, w, now, t.first),
			Apdex:             apdex[key].score(),
			Points:            make([]AppTrafficPoint, 0, int(cw.to.Sub(cw.from)/cw.bucket)),
		}
		if pt := prev[key]; pt.Requests > 0 {
			row.Previous = &AppTrafficTotals{Requests: pt.Requests, ClientErrors: pt.ClientErrors, ServerErrors: pt.ServerErrors, ErrorRate: pt.ErrorRate, P95Ms: pt.P95Ms}
		}
		got := series[a.ID]
		for ts := cw.from; ts.Before(cw.to); ts = ts.Add(cw.bucket) {
			pt := got[ts.Unix()]
			pt.TS = ts
			row.Points = append(row.Points, pt)
		}
		if sev, ok := openSeverity[a.ID]; ok {
			row.OpenIncidentSeverity = &sev
		}
		if reporting != nil {
			row.Reporting = reporting[a.ID]
			if row.Reporting == nil {
				row.Reporting = &AppReporting{Status: StatusNever, Environments: []AppEnvironmentReporting{}, SDKs: []AppSDK{}, Releases: []AppRunningRelease{}}
			}
		}
		if s.ingestStats != nil {
			today, err := s.appIngestToday(ctx, a.ID, now)
			if err != nil {
				return nil, err
			}
			row.IngestToday = today
		}
		b.Apps = append(b.Apps, row)
	}
	return out, nil
}

// appIngestToday reads an app's ingest counters and SDK drops of the current UTC day.
func (s *Service) appIngestToday(ctx context.Context, app uuid.UUID, now time.Time) (*AppIngestToday, error) {
	days := []time.Time{now.UTC().Truncate(24 * time.Hour)}
	counts, err := s.ingestStats.Days(ctx, app, days)
	if err != nil {
		return nil, internalError("ingest stats", err)
	}
	out := &AppIngestToday{RejectedByReason: []RejectedRecords{}}
	if len(counts) == 1 {
		out.Accepted, out.Rejected = counts[0].Accepted, counts[0].Rejected
	}
	if u, ok := s.ingestStats.(UsageReader); ok && out.Rejected > 0 {
		usage, err := u.AppUsage(ctx, app, days)
		if err != nil {
			return nil, internalError("ingest usage", err)
		}
		byReason := map[string]int64{}
		for _, d := range usage {
			for reason, n := range d.RejectedBy {
				byReason[reason] += n
			}
		}
		for reason, n := range byReason {
			if strings.HasPrefix(reason, "filtered_") {
				out.Filtered += n
			}
			out.RejectedByReason = append(out.RejectedByReason, RejectedRecords{Reason: reason, Records: n})
		}
		slices.SortFunc(out.RejectedByReason, func(a, b RejectedRecords) int {
			return cmp.Or(cmp.Compare(b.Records, a.Records), cmp.Compare(a.Reason, b.Reason))
		})
	}
	r, ok := s.ingestStats.(SDKDropReader)
	if !ok {
		return out, nil
	}
	drops, err := r.SDKDrops(ctx, app, days)
	if err != nil {
		return nil, internalError("SDK drops", err)
	}
	byReason := map[string]int64{}
	for _, day := range drops {
		for _, d := range day {
			out.SDKDropped += d.Records
			byReason[d.Reason] += d.Records
		}
	}
	for reason, n := range byReason {
		if top := byReason[out.DropReason]; n > top || (n == top && reason < out.DropReason) {
			out.DropReason = reason
		}
	}
	return out, nil
}

// openIncidentSeverities is each app's worst open Incident Severity in env ("" for every
// environment). Without the alert pool no app has one.
func (s *Service) openIncidentSeverities(ctx context.Context, project uuid.UUID, env string) (map[uuid.UUID]string, error) {
	if s.alerts == nil || s.alerts.pool == nil {
		return nil, nil
	}
	arg := db.ListWorstOpenIncidentSeverityByAppParams{ProjectID: project}
	if env != "" {
		arg.Environment = &env
	}
	rows, err := db.New(s.alerts.pool).ListWorstOpenIncidentSeverityByApp(ctx, arg)
	if err != nil {
		return nil, internalError("open incident severities", err)
	}
	out := make(map[uuid.UUID]string, len(rows))
	for _, r := range rows {
		out[r.AppID] = r.Severity
	}
	return out, nil
}

// appTotals reads the summary totals of every app over w, by app id; an app without requests has
// no entry.
func (s *Service) appTotals(ctx context.Context, rules metricRules, tenant string, targs []any, where string, args []any, w window) (map[string]summaryTotals, error) {
	expected, err := s.expectedErrors(ctx, rules, tenant, targs, w.from, w.to, appKeyExpr)
	if err != nil {
		return nil, err
	}
	src := sourceOf(w, RouteInput{})
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`
		SELECT app_id, %s, %s, toDateTime(min(%s))
		FROM %s WHERE %s AND %s >= ? AND %s < ?
		GROUP BY app_id`, src.split, src.quantiles, src.ts, src.table, where, src.ts, src.ts),
		append(append([]any{}, args...), w.from, w.to)...)
	if err != nil {
		return nil, internalError("app totals", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]summaryTotals{}
	for rows.Next() {
		var (
			app uuid.UUID
			t   = summaryTotals{From: w.from, To: w.to}
			q   []float32
		)
		if err := rows.Scan(&app, &t.Requests, &t.ClientErrors, &t.ServerErrors, &q, &t.first); err != nil {
			return nil, internalError("app totals", err)
		}
		if t.Requests == 0 {
			continue
		}
		key := app.String()
		expected[key].subtract(&t.ClientErrors, &t.ServerErrors)
		t.ErrorRate = float64(t.ClientErrors+t.ServerErrors) / float64(t.Requests)
		t.P50Ms, t.P95Ms, t.P99Ms = quantile(q, 0), quantile(q, 3), quantile(q, 4)
		t.first = t.first.UTC().Truncate(time.Minute)
		out[key] = t
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("app totals", err)
	}
	return out, nil
}

// appSeries reads every app's requests and errors per bucket of w, by app id and bucket start
// (unix seconds).
func (s *Service) appSeries(ctx context.Context, rules metricRules, tenant string, targs []any, where string, args []any, w window) (map[uuid.UUID]map[int64]AppTrafficPoint, error) {
	seconds := int(w.bucket.Seconds())
	expected, err := s.expectedErrors(ctx, rules, tenant, targs, w.from, w.to,
		fmt.Sprintf("concat(toString(app_id), ' ', toString(toUnixTimestamp(toStartOfInterval(timestamp, INTERVAL %d SECOND))))", seconds))
	if err != nil {
		return nil, err
	}
	src := sourceOf(w, RouteInput{})
	rows, err := s.ch.Query(ctx, fmt.Sprintf(`
		SELECT app_id, toDateTime(toStartOfInterval(%s, INTERVAL %d SECOND)) AS ts, %s
		FROM %s WHERE %s AND %s >= ? AND %s < ?
		GROUP BY app_id, ts`, src.ts, seconds, src.split, src.table, where, src.ts, src.ts),
		append(append([]any{}, args...), w.from, w.to)...)
	if err != nil {
		return nil, internalError("app series", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[uuid.UUID]map[int64]AppTrafficPoint{}
	for rows.Next() {
		var (
			app uuid.UUID
			pt  AppTrafficPoint
		)
		if err := rows.Scan(&app, &pt.TS, &pt.Requests, &pt.ClientErrors, &pt.ServerErrors); err != nil {
			return nil, internalError("app series", err)
		}
		unix := pt.TS.UTC().Unix()
		expected[app.String()+" "+strconv.FormatInt(unix, 10)].subtract(&pt.ClientErrors, &pt.ServerErrors)
		if out[app] == nil {
			out[app] = map[int64]AppTrafficPoint{}
		}
		out[app][unix] = pt
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("app series", err)
	}
	return out, nil
}

// appReportings folds the heartbeat rows (one per app, environment and SDK version) into each
// app's reporting state.
func appReportings(rows []db.ListProjectAppHeartbeatsRow, now time.Time) map[uuid.UUID]*AppReporting {
	byApp := map[uuid.UUID][]db.ListProjectAppHeartbeatsRow{}
	for _, r := range rows {
		byApp[r.AppID] = append(byApp[r.AppID], r)
	}
	out := make(map[uuid.UUID]*AppReporting, len(byApp))
	for app, rs := range byApp {
		rep := &AppReporting{Status: StatusNever, Environments: []AppEnvironmentReporting{}, SDKs: []AppSDK{}, Releases: []AppRunningRelease{}}
		envs := map[string]time.Time{}
		releases := map[[2]string]int{}
		var last time.Time
		for _, r := range rs {
			seen := r.LastSeenAt.UTC()
			if seen.After(envs[r.Environment]) {
				envs[r.Environment] = seen
			}
			if seen.After(last) {
				last = seen
			}
			if r.LiveInstances > 0 {
				rep.LiveInstances += int(r.LiveInstances)
				releases[[2]string{r.Environment, r.Release}] += int(r.LiveInstances)
			}
		}
		for k, n := range releases {
			rep.Releases = append(rep.Releases, AppRunningRelease{Environment: k[0], Release: k[1], LiveInstances: n})
		}
		slices.SortFunc(rep.Releases, func(a, b AppRunningRelease) int {
			return cmp.Or(cmp.Compare(a.Environment, b.Environment), cmp.Compare(a.Release, b.Release))
		})
		if !last.IsZero() {
			rep.LastSeenAt = &last
			rep.Status = reportingState(now, last)
		}
		for env, seen := range envs {
			if !recentEnvironment(now, seen, last) {
				continue
			}
			rep.Environments = append(rep.Environments, AppEnvironmentReporting{Environment: env, Status: reportingState(now, seen), LastSeenAt: seen})
		}
		slices.SortFunc(rep.Environments, func(a, b AppEnvironmentReporting) int { return cmp.Compare(a.Environment, b.Environment) })

		sdks := map[string]*AppSDK{}
		for _, r := range rs {
			if r.SdkName == "" || r.LastSeenAt.UTC().Before(last.Add(-sdkVersionWindow)) {
				continue
			}
			sdk := sdks[r.SdkName]
			if sdk == nil {
				sdk = &AppSDK{Name: r.SdkName, Versions: []string{}, LatestVersion: latestSDKVersion(r.SdkName)}
				sdks[r.SdkName] = sdk
			}
			if r.SdkVersion != "" && !slices.Contains(sdk.Versions, r.SdkVersion) {
				sdk.Versions = append(sdk.Versions, r.SdkVersion)
			}
			if sdkOutdated(r.SdkVersion, sdk.LatestVersion) {
				// Only running instances: processes of earlier deploys are history.
				sdk.OutdatedInstances += int(r.LiveInstances)
			}
		}
		for _, sdk := range sdks {
			slices.SortFunc(sdk.Versions, compareVersions)
			rep.SDKs = append(rep.SDKs, *sdk)
		}
		slices.SortFunc(rep.SDKs, func(a, b AppSDK) int { return cmp.Compare(a.Name, b.Name) })
		out[app] = rep
	}
	return out
}
