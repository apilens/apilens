package alerts

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/incidents"
)

// errorBurnLookback is how far back Error burn reads: its longest window.
const errorBurnLookback = 6 * time.Hour

// WithDetectors makes RunDue evaluate the built-in Detectors after the
// rules. Without it no Detector is evaluated (the Detectors switch is off).
func (e *Evaluator) WithDetectors() *Evaluator {
	e.detectors = true
	return e
}

// detectorScope is where a Detector judges: an app and environment, and an
// endpoint ("METHOD /route") or "" for the app-level view. An Issue
// Detector judges an Issue's Fingerprint in an environment instead.
type detectorScope struct {
	project     uuid.UUID
	app         uuid.UUID
	env         string
	endpoint    string
	fingerprint string
}

// endpointScope is the scope of one endpoint of an app environment.
func endpointScope(project, app uuid.UUID, env, method, path string) detectorScope {
	return detectorScope{project: project, app: app, env: env, endpoint: method + " " + path}
}

// seasonalHours are the hours of the same hour of the week in each of the
// previous detect.SeasonalWeeks weeks, the latest week first.
func seasonalHours(at time.Time) []time.Time {
	hour := at.UTC().Truncate(time.Hour)
	hours := make([]time.Time, 0, detect.SeasonalWeeks)
	for w := 1; w <= detect.SeasonalWeeks; w++ {
		hours = append(hours, hour.Add(-time.Duration(w)*7*24*time.Hour))
	}
	return hours
}

// key is the scope within an app and environment as detector_state stores it.
func (s detectorScope) key() string {
	if s.fingerprint != "" {
		return s.fingerprint
	}
	return s.endpoint
}

// endpointScoped is whether a Detector judges endpoints (the others judge
// Issues).
func endpointScoped(key detect.Key) bool {
	return key == detect.ErrorBurn || key == detect.ClientErrorBurst || key == detect.LatencyRegression || key == detect.TrafficDrop
}

// listsEveryScope is whether a Detector's findings hold every scope it has a
// verdict for, so a scope with a state but no finding is clear: an Issue
// Detector lists the Issues that still breach, Traffic drop the scopes that
// still have a Baseline.
func listsEveryScope(key detect.Key) bool {
	return !endpointScoped(key) || key == detect.TrafficDrop
}

func scopeOfState(key detect.Key, st db.DetectorState) detectorScope {
	s := detectorScope{project: st.ProjectID, app: st.AppID, env: st.Environment}
	if endpointScoped(key) {
		s.endpoint = st.ScopeKey
	} else {
		s.fingerprint = st.ScopeKey
	}
	return s
}

// burnFinding is a scope's judgment: whether it breaches, with the observed
// success rate, and whether the scope saw traffic in the last 5 minutes at
// all (a scope that did not has no data and keeps its state).
type burnFinding struct {
	breached bool
	observed float64
	// baseline is what observed is judged against: the success target of
	// Error burn, the limit of an Issue Detector.
	baseline float64
	hasData  bool
	// issueTitle is the Issue an Issue Detector's Alert is about.
	issueTitle string
}

// RunDetectors evaluates every Detector at now for every project where it is
// on. A scope that fails to record is logged and skipped, so one cannot hold
// up the others; it is retried on the next run. Only failing to read is an
// error.
func (e *Evaluator) RunDetectors(ctx context.Context, now time.Time) error {
	for _, key := range []detect.Key{detect.ErrorBurn, detect.ClientErrorBurst, detect.LatencyRegression, detect.NewIssue, detect.IssueEscalation, detect.TrafficDrop} {
		if err := e.runDetector(ctx, key, now); err != nil {
			return err
		}
	}
	return nil
}

func (e *Evaluator) runDetector(ctx context.Context, key detect.Key, now time.Time) error {
	q := db.New(e.pool)
	apps, err := q.ListDetectorApps(ctx, string(key))
	if err != nil {
		return fmt.Errorf("alerts: list detector apps: %w", err)
	}
	states, err := q.ListDetectorStates(ctx, string(key))
	if err != nil {
		return fmt.Errorf("alerts: list detector states: %w", err)
	}
	appNames := make(map[uuid.UUID]db.ListDetectorAppsRow, len(apps))
	for _, a := range apps {
		appNames[a.ID] = a
	}
	excluded, err := e.loadExclusions(ctx, key)
	if err != nil {
		return err
	}
	var findings map[detectorScope]burnFinding
	switch key {
	case detect.NewIssue:
		findings, err = e.newIssueFindings(ctx, now, appNames)
	case detect.IssueEscalation:
		findings, err = e.escalationFindings(ctx, now, appNames)
	case detect.ClientErrorBurst:
		findings, err = e.clientErrorBurstFindings(ctx, now, appNames, excluded)
	case detect.LatencyRegression:
		findings, err = e.latencyRegressionFindings(ctx, now, appNames)
	case detect.TrafficDrop:
		findings, err = e.trafficDropFindings(ctx, now, appNames)
	default:
		findings, err = e.errorBurnFindings(ctx, now, excluded)
	}
	if err != nil {
		return err
	}
	todo := map[detectorScope]burnFinding{}
	for s, f := range findings {
		if a, ok := appNames[s.app]; ok && a.ProjectID == s.project && f.breached && !excluded.skips(s.project, s.app, s.endpoint) {
			todo[s] = f
		}
	}
	for _, st := range states {
		s := scopeOfState(key, st)
		if _, ok := todo[s]; ok {
			continue
		}
		f, found := findings[s]
		if excluded.skips(s.project, s.app, s.endpoint) {
			// A scope that was excluded while firing is clear.
			f, found = burnFinding{hasData: true}, true
		}
		if !found && listsEveryScope(key) {
			// A Detector that lists every scope it has a verdict for: a
			// missing one is clear (an Issue resolved, ignored or no longer
			// new; a scope without a Baseline).
			f = burnFinding{hasData: true}
		}
		if !f.hasData {
			continue
		}
		todo[s] = f
	}

	scopes := make([]detectorScope, 0, len(todo))
	var held *degradedProjects
	if key == detect.TrafficDrop {
		held = newDegradedProjects(ctx, e.ingest, now, func(msg string, args ...any) { e.logger.WarnContext(ctx, msg, args...) })
	}
	for s := range todo {
		// While APILens's own ingest is in trouble silence is not the app's
		// fault: nothing opens and nothing resolves for the project.
		if held != nil && held.has(s.project) {
			continue
		}
		scopes = append(scopes, s)
	}
	sort.Slice(scopes, func(i, j int) bool {
		a, b := scopes[i], scopes[j]
		return a.project.String()+a.app.String()+a.env+a.key() < b.project.String()+b.app.String()+b.env+b.key()
	})
	for _, s := range scopes {
		app, ok := appNames[s.app]
		if !ok {
			continue
		}
		f := todo[s]
		var t Transition
		err := pgx.BeginFunc(ctx, e.pool, func(tx pgx.Tx) error {
			var err error
			t, err = recordDetector(ctx, db.New(tx), key, s, app.Name, f, now)
			if err != nil || t.Incident == nil || e.jobs == nil {
				return err
			}
			return notifyIncident(ctx, db.New(tx), e.jobs, tx, *t.Incident)
		})
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			e.logger.WarnContext(ctx, "alerts: detector evaluation failed", "detector", key, "app_id", s.app, "scope", s.key(), "error", err)
			continue
		}
		if t.Event != nil {
			e.events.WithLabelValues(t.Action.String()).Inc()
		}
	}
	return nil
}

// errorBurnFindings reads the per-minute rollup once for every project and
// judges each endpoint and each app-level view. The windows end at the start
// of the minute of now, so the minute still being written is left out. A
// window's rate counts requests, not minutes, so minutes without data
// neither dilute it nor count as clean.
func (e *Evaluator) errorBurnFindings(ctx context.Context, now time.Time, x exclusions) (map[detectorScope]burnFinding, error) {
	end := now.UTC().Truncate(time.Minute)
	ago := func(d time.Duration) time.Time { return end.Add(-d) }
	clientFailures, err := e.serverCausedFailures(ctx, end, x)
	if err != nil {
		return nil, err
	}
	excludedStatus, err := e.excludedBurnWindows(ctx, x, end)
	if err != nil {
		return nil, err
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path,
       sumIf(requests, bucket >= ?), sumIf(server_errors, bucket >= ?),
       sumIf(requests, bucket >= ?), sumIf(server_errors, bucket >= ?),
       sumIf(requests, bucket >= ?), sumIf(server_errors, bucket >= ?),
       sum(requests), sum(server_errors)
FROM api_requests_1m
WHERE bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path`,
		ago(5*time.Minute), ago(5*time.Minute), ago(30*time.Minute), ago(30*time.Minute),
		ago(time.Hour), ago(time.Hour), ago(errorBurnLookback), end)
	if err != nil {
		return nil, fmt.Errorf("alerts: error burn query: %w", err)
	}
	defer func() { _ = rows.Close() }()

	type appView struct{ rest, all detect.Windows }
	apps := map[detectorScope]*appView{}
	out := map[detectorScope]burnFinding{}
	for rows.Next() {
		var (
			s                  detectorScope
			method, path       string
			r5, f5, r30, f30   uint64
			r60, f60, r360, f6 uint64
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &r5, &f5, &r30, &f30, &r60, &f60, &r360, &f6); err != nil {
			return nil, fmt.Errorf("alerts: scan error burn: %w", err)
		}
		s = endpointScope(s.project, s.app, s.env, method, path)
		if x.skips(s.project, s.app, s.endpoint) {
			out[s] = burnFinding{hasData: true}
			continue
		}
		scope := burnScope{s.project, s.app, s.env, method, path}
		extra, gone := clientFailures[scope], excludedStatus[scope]
		f5, f30, f60, f6 = f5+extra[0], f30+extra[1], f60+extra[2], f6+extra[3]
		r5, r30, r60, r360 = subtract(r5, gone[0].requests), subtract(r30, gone[1].requests), subtract(r60, gone[2].requests), subtract(r360, gone[3].requests)
		f5, f30, f60, f6 = subtract(f5, gone[0].server), subtract(f30, gone[1].server), subtract(f60, gone[2].server), subtract(f6, gone[3].server)
		w := detect.Windows{
			M5: detect.Window{Requests: r5, Failures: f5}, M30: detect.Window{Requests: r30, Failures: f30},
			H1: detect.Window{Requests: r60, Failures: f60}, H6: detect.Window{Requests: r360, Failures: f6},
		}
		breached, observed := detect.JudgeErrorBurn(w)
		out[s] = burnFinding{breached: breached, observed: observed, baseline: detect.ErrorBurnTarget, hasData: r5 > 0}

		appScope := detectorScope{project: s.project, app: s.app, env: s.env}
		v := apps[appScope]
		if v == nil {
			v = &appView{}
			apps[appScope] = v
		}
		v.rest = v.rest.Add(w.BelowMinimum())
		v.all = v.all.Add(w)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: read error burn: %w", err)
	}
	for s, v := range apps {
		breached, observed := detect.JudgeErrorBurn(v.rest)
		out[s] = burnFinding{breached: breached, observed: observed, baseline: detect.ErrorBurnTarget, hasData: v.all.M5.Requests > 0}
	}
	return out, nil
}

type burnScope struct {
	project, app uuid.UUID
	env, method  string
	path         string
}

type responseFingerprint struct {
	project, app uuid.UUID
	fingerprint  string
}

// serverCausedFingerprints are the 4xx response Fingerprints that count as
// server failures (suggested or confirmed server-caused, never rejected).
func (e *Evaluator) serverCausedFingerprints(ctx context.Context) (map[responseFingerprint]bool, []string, error) {
	pgRows, err := e.pool.Query(ctx, `SELECT project_id, app_id, fingerprint FROM issues
		WHERE source = 'response' AND status_code < 500 AND server_caused IN ('suggested', 'confirmed')`)
	if err != nil {
		return nil, nil, fmt.Errorf("alerts: server-caused fingerprints: %w", err)
	}
	defer pgRows.Close()
	counting := map[responseFingerprint]bool{}
	var fingerprints []string
	for pgRows.Next() {
		var f responseFingerprint
		if err := pgRows.Scan(&f.project, &f.app, &f.fingerprint); err != nil {
			return nil, nil, fmt.Errorf("alerts: server-caused fingerprints: %w", err)
		}
		counting[f] = true
		fingerprints = append(fingerprints, f.fingerprint)
	}
	return counting, fingerprints, pgRows.Err()
}

// serverCausedClientErrors counts, per endpoint, the responses of the
// server-caused 4xx Fingerprints in [from, to). Client error burst leaves
// them out of its 4xx counts.
func (e *Evaluator) serverCausedClientErrors(ctx context.Context, from, to time.Time, x exclusions) (map[detectorScope]uint64, error) {
	counting, fingerprints, err := e.serverCausedFingerprints(ctx)
	if err != nil || len(fingerprints) == 0 {
		return nil, err
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, fingerprint, status_code, sum(occurrences)
FROM api_errors_1m
WHERE source = 'response' AND status_code >= 400 AND status_code < 500 AND fingerprint IN ? AND bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path, fingerprint, status_code`, fingerprints, from, to)
	if err != nil {
		return nil, fmt.Errorf("alerts: server-caused client errors query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope]uint64{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			f            responseFingerprint
			code         uint16
			n            uint64
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &f.fingerprint, &code, &n); err != nil {
			return nil, fmt.Errorf("alerts: scan server-caused client errors: %w", err)
		}
		f.project, f.app = s.project, s.app
		if !counting[f] || x.status(s.project, s.app, code) {
			continue
		}
		s = endpointScope(s.project, s.app, s.env, method, path)
		out[s] += n
	}
	return out, rows.Err()
}

// serverCausedFailures counts, per endpoint, the responses of the 4xx
// Fingerprints that count as server failures (suggested or confirmed
// server-caused, never rejected) in the 5-minute, 30-minute, 1-hour and
// 6-hour windows ending at end. They add to the endpoint's 5xx failures.
func (e *Evaluator) serverCausedFailures(ctx context.Context, end time.Time, x exclusions) (map[burnScope][4]uint64, error) {
	counting, fingerprints, err := e.serverCausedFingerprints(ctx)
	if err != nil {
		return nil, err
	}
	if len(fingerprints) == 0 {
		return nil, nil
	}
	ago := func(d time.Duration) time.Time { return end.Add(-d) }
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, fingerprint, status_code,
       sumIf(occurrences, bucket >= ?), sumIf(occurrences, bucket >= ?), sumIf(occurrences, bucket >= ?), sum(occurrences)
FROM api_errors_1m
WHERE source = 'response' AND status_code >= 400 AND status_code < 500 AND fingerprint IN ? AND bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path, fingerprint, status_code`,
		ago(5*time.Minute), ago(30*time.Minute), ago(time.Hour), fingerprints, ago(errorBurnLookback), end)
	if err != nil {
		return nil, fmt.Errorf("alerts: server-caused failures query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[burnScope][4]uint64{}
	for rows.Next() {
		var s burnScope
		var f responseFingerprint
		var code uint16
		var n5, n30, n60, n360 uint64
		if err := rows.Scan(&s.project, &s.app, &s.env, &s.method, &s.path, &f.fingerprint, &code, &n5, &n30, &n60, &n360); err != nil {
			return nil, fmt.Errorf("alerts: scan server-caused failures: %w", err)
		}
		f.project, f.app = s.project, s.app
		if !counting[f] || x.status(s.project, s.app, code) {
			continue
		}
		sum := out[s]
		out[s] = [4]uint64{sum[0] + n5, sum[1] + n30, sum[2] + n60, sum[3] + n360}
	}
	return out, rows.Err()
}

// detectorTxStore is the control-plane subset recording a Detector's
// evaluation uses inside its transaction; *db.Queries satisfies it.
type detectorTxStore interface {
	incidents.Store
	LockDetectorScope(ctx context.Context, scope string) error
	GetDetectorState(ctx context.Context, arg db.GetDetectorStateParams) (db.DetectorState, error)
	UpsertDetectorState(ctx context.Context, arg db.UpsertDetectorStateParams) error
	DeleteDetectorState(ctx context.Context, arg db.DeleteDetectorStateParams) error
	GetOpenDetectorAlertEvent(ctx context.Context, arg db.GetOpenDetectorAlertEventParams) (db.AlertEvent, error)
	OpenDetectorAlertEvent(ctx context.Context, arg db.OpenDetectorAlertEventParams) (db.AlertEvent, error)
	ResolveAlertEvent(ctx context.Context, arg db.ResolveAlertEventParams) (db.AlertEvent, error)
}

// recordDetector steps one scope's state with f and writes the new state and
// the Alert change through s, which must be bound to one transaction, as
// recordEvaluation does for a rule: a scope is locked first, and an
// evaluation at or before the stored one changes nothing. A breach triggers
// at once and a clear resolves the Alert at once.
func recordDetector(ctx context.Context, s detectorTxStore, key detect.Key, scope detectorScope, appName string, f burnFinding, now time.Time) (Transition, error) {
	lock := fmt.Sprintf("detector:%s:%s:%s:%s:%s", scope.project, key, scope.app, scope.env, scope.key())
	if err := s.LockDetectorScope(ctx, lock); err != nil {
		return Transition{}, fmt.Errorf("alerts: lock detector scope: %w", err)
	}
	stateKey := db.GetDetectorStateParams{
		ProjectID: scope.project, Detector: string(key), AppID: scope.app, Environment: scope.env, ScopeKey: scope.key(),
	}
	prev := State{Status: StatusOK, Since: now}
	stored, err := s.GetDetectorState(ctx, stateKey)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return Transition{}, fmt.Errorf("alerts: read detector state: %w", err)
	default:
		prev = State{Status: Status(stored.Status), Since: stored.StatusSince}
		if !now.After(stored.EvaluatedAt) {
			return Transition{From: prev, To: prev, Replayed: true}, nil
		}
	}

	// A scope that clears resolves its Alert at once; the Incident resolves
	// after incidents.AutoResolveAfter clear minutes (ResolveQuietIncidents).
	next, action := Step(prev, f.breached, now, detectorDelays(key))
	t := Transition{From: prev, To: next, Action: action}
	openKey := db.GetOpenDetectorAlertEventParams{
		ProjectID: &scope.project, Detector: string(key), AppID: &scope.app, Environment: &scope.env, Endpoint: scope.endpoint, Fingerprint: scope.fingerprint,
	}
	switch action {
	case ActionTrigger:
		ev, err := s.GetOpenDetectorAlertEvent(ctx, openKey)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			var endpoint *string
			if scope.endpoint != "" {
				endpoint = &scope.endpoint
			}
			var fingerprint *string
			if scope.fingerprint != "" {
				fingerprint = &scope.fingerprint
			}
			ev, err = s.OpenDetectorAlertEvent(ctx, db.OpenDetectorAlertEventParams{
				ID: uuid.New(), ProjectID: &scope.project, AppID: &scope.app, Environment: &scope.env, Endpoint: endpoint,
				Detector: addr(string(key)), Value: f.observed, Baseline: addr(f.baseline), StartedAt: now,
				SourceName: key.Name(), Fingerprint: fingerprint,
			})
			if err != nil {
				return Transition{}, fmt.Errorf("alerts: open detector alert: %w", err)
			}
			inc, placed, err := incidents.Place(ctx, s, incidents.Alert{
				ID: ev.ID, Source: incidents.Source{Kind: incidents.SourceDetector, Key: string(key), Name: key.Name()}, Signal: detectorSignal(key),
				ProjectID: scope.project, AppID: scope.app, AppName: appName, Environment: scope.env,
				Endpoint: scope.endpoint, Fingerprint: scope.fingerprint, IssueTitle: f.issueTitle, StartedAt: now, At: now,
			})
			if err != nil {
				return Transition{}, fmt.Errorf("alerts: place alert: %w", err)
			}
			ev.IncidentID, ev.SourceName = &inc.ID, key.Name()
			switch placed {
			case incidents.Opened:
				t.Incident = &IncidentChange{ID: inc.ID, Kind: NotifyOpened, At: now}
			case incidents.Reopened:
				t.Incident = &IncidentChange{ID: inc.ID, Kind: NotifyReopened, At: now}
			}
		case err != nil:
			return Transition{}, fmt.Errorf("alerts: open detector alert: %w", err)
		}
		t.Event = &ev
	case ActionResolve:
		ev, err := s.GetOpenDetectorAlertEvent(ctx, openKey)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return Transition{}, fmt.Errorf("alerts: resolve detector alert: %w", err)
		default:
			ev, err = s.ResolveAlertEvent(ctx, db.ResolveAlertEventParams{ID: ev.ID, EndedAt: now})
			if err != nil {
				return Transition{}, fmt.Errorf("alerts: resolve detector alert: %w", err)
			}
			if err := incidents.AlertResolved(ctx, s, ev, incidents.ActorDetector); err != nil {
				return Transition{}, fmt.Errorf("alerts: resolve alert in incident: %w", err)
			}
			t.Event = &ev
		}
	}

	if next.Status == StatusOK {
		err = s.DeleteDetectorState(ctx, db.DeleteDetectorStateParams(stateKey))
	} else {
		err = s.UpsertDetectorState(ctx, db.UpsertDetectorStateParams{
			ProjectID: scope.project, Detector: string(key), AppID: scope.app, Environment: scope.env, ScopeKey: scope.key(),
			Status: string(next.Status), StatusSince: next.Since, EvaluatedAt: now,
		})
	}
	if err != nil {
		return Transition{}, fmt.Errorf("alerts: record detector state: %w", err)
	}
	return t, nil
}

// detectorDelays is how long a Detector's breach must last to open its Alert:
// none, except Latency regression, which needs consecutive evaluations.
func detectorDelays(key detect.Key) Delays {
	if key == detect.LatencyRegression {
		return Delays{NotifyAfter: detect.LatencyNotifyAfter}
	}
	return Delays{}
}

func addr[T any](v T) *T { return &v }

// detectorSignal is what a Detector's Alerts are about: latency for the latency
// Detector, neither for a traffic drop (which can explain both), failures for
// the rest.
func detectorSignal(key detect.Key) incidents.Signal {
	switch key {
	case detect.LatencyRegression:
		return incidents.SignalLatency
	case detect.TrafficDrop:
		return incidents.SignalAny
	}
	return incidents.SignalFailure
}
