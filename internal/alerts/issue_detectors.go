package alerts

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// issueKey is the identity of an Issue: one per app and Fingerprint.
type issueKey struct {
	project, app uuid.UUID
	version      uint8
	fingerprint  string
}

type issueRef struct {
	id        uuid.UUID
	title     string
	firstSeen time.Time
}

// detectableIssue selects the Issues the Issue Detectors judge: exceptions, 5xx
// responses, and the 4xx responses that count as server failures unless a
// person rejected them.
const detectableIssue = `(source = 'exception' OR (source = 'response' AND server_caused IS DISTINCT FROM 'rejected'
	AND (status_code >= 500 OR server_caused IN ('suggested', 'confirmed'))))`

// loadIssues reads the detectable Issues that are not ignored with one of the
// Fingerprints, in the apps of appNames. An Issue that is ignored, or whose
// app is not evaluated, never triggers an Issue Detector.
func (e *Evaluator) loadIssues(ctx context.Context, fingerprints []string, appNames map[uuid.UUID]db.ListDetectorAppsRow) (map[issueKey]issueRef, error) {
	out := map[issueKey]issueRef{}
	if len(fingerprints) == 0 {
		return out, nil
	}
	rows, err := e.pool.Query(ctx, `
SELECT id, project_id, app_id, fingerprint_version, fingerprint, title, first_seen
FROM issues
WHERE `+detectableIssue+` AND status <> 'ignored' AND fingerprint = ANY($1)`, fingerprints)
	if err != nil {
		return nil, fmt.Errorf("alerts: list issues: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			k issueKey
			r issueRef
			v int16
		)
		if err := rows.Scan(&r.id, &k.project, &k.app, &v, &k.fingerprint, &r.title, &r.firstSeen); err != nil {
			return nil, fmt.Errorf("alerts: scan issue: %w", err)
		}
		k.version = uint8(v)
		if a, ok := appNames[k.app]; ok && a.ProjectID == k.project {
			out[k] = r
		}
	}
	return out, rows.Err()
}

// newIssueFindings judges every Issue first seen within detect.NewIssueWindow
// per environment: it breaches once its Fingerprint occurred 5 times or in 2
// separate minutes, while it still occurred in the last detect.NewIssueRecent.
// The minute still being written is left out. An Issue the
// upkeep job has not created yet is picked up on a later run.
func (e *Evaluator) newIssueFindings(ctx context.Context, now time.Time, appNames map[uuid.UUID]db.ListDetectorAppsRow) (map[detectorScope]burnFinding, error) {
	end := now.UTC().Truncate(time.Minute)
	since := end.Add(-detect.NewIssueWindow)
	rows, err := e.pool.Query(ctx, `SELECT fingerprint FROM issues WHERE `+detectableIssue+` AND first_seen >= $1`, since)
	if err != nil {
		return nil, fmt.Errorf("alerts: list new issues: %w", err)
	}
	var fingerprints []string
	for rows.Next() {
		var f string
		if err := rows.Scan(&f); err != nil {
			rows.Close()
			return nil, fmt.Errorf("alerts: scan new issue: %w", err)
		}
		fingerprints = append(fingerprints, f)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: list new issues: %w", err)
	}
	issues, err := e.loadIssues(ctx, fingerprints, appNames)
	if err != nil {
		return nil, err
	}

	counts, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, fingerprint_version, fingerprint, sum(occurrences), uniqExact(bucket), sumIf(occurrences, bucket >= ?)
FROM api_errors_1m
WHERE source IN ('exception', 'response') AND bucket >= ? AND bucket < ? AND fingerprint IN ?
GROUP BY project_id, app_id, environment, fingerprint_version, fingerprint`, end.Add(-detect.NewIssueRecent), since, end, fingerprints)
	if err != nil {
		return nil, fmt.Errorf("alerts: new issue query: %w", err)
	}
	defer func() { _ = counts.Close() }()
	out := map[detectorScope]burnFinding{}
	for counts.Next() {
		var (
			k           issueKey
			env         string
			occurrences uint64
			minutes     uint64
			recent      uint64
		)
		if err := counts.Scan(&k.project, &k.app, &env, &k.version, &k.fingerprint, &occurrences, &minutes, &recent); err != nil {
			return nil, fmt.Errorf("alerts: scan new issue: %w", err)
		}
		issue, ok := issues[k]
		if !ok || issue.firstSeen.Before(since) {
			continue
		}
		out[detectorScope{project: k.project, app: k.app, env: env, fingerprint: k.fingerprint}] = burnFinding{
			breached: detect.NewIssueBreached(occurrences, int(minutes), recent), observed: float64(occurrences),
			baseline: detect.NewIssueOccurrences, hasData: true, issueTitle: issue.title,
		}
	}
	return out, counts.Err()
}

type hourlyKey struct {
	issueKey
	env string
}

// escalationFindings judges every Issue that occurred in the current hour
// against its hourly limit in that environment. Limits come from
// issue_escalation_limits and are recomputed when older than
// detect.EscalationRecompute, so the week of hourly counts is read once a day
// per Issue, not every minute.
func (e *Evaluator) escalationFindings(ctx context.Context, now time.Time, appNames map[uuid.UUID]db.ListDetectorAppsRow) (map[detectorScope]burnFinding, error) {
	hour := now.UTC().Truncate(time.Hour)
	current := map[hourlyKey]uint64{}
	var fingerprints []string
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, fingerprint_version, fingerprint, sum(occurrences)
FROM api_errors_1h
WHERE source IN ('exception', 'response') AND bucket = ?
GROUP BY project_id, app_id, environment, fingerprint_version, fingerprint`, hour)
	if err != nil {
		return nil, fmt.Errorf("alerts: escalation query: %w", err)
	}
	for rows.Next() {
		var (
			k hourlyKey
			n uint64
		)
		if err := rows.Scan(&k.project, &k.app, &k.env, &k.version, &k.fingerprint, &n); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("alerts: scan escalation: %w", err)
		}
		current[k] = n
		fingerprints = append(fingerprints, k.fingerprint)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: read escalation: %w", err)
	}
	issues, err := e.loadIssues(ctx, fingerprints, appNames)
	if err != nil {
		return nil, err
	}

	limits, err := e.escalationLimits(ctx, now, hour, current, issues)
	if err != nil {
		return nil, err
	}
	out := map[detectorScope]burnFinding{}
	for k, n := range current {
		issue, ok := issues[k.issueKey]
		limit := limits[limitKey{issue.id, k.env}]
		if !ok || limit <= 0 {
			continue
		}
		out[detectorScope{project: k.project, app: k.app, env: k.env, fingerprint: k.fingerprint}] = burnFinding{
			breached: float64(n) > limit, observed: float64(n), baseline: limit, hasData: true, issueTitle: issue.title,
		}
	}
	return out, nil
}

type limitKey struct {
	issue uuid.UUID
	env   string
}

// escalationLimits returns the hourly limit of each (Issue, environment) in
// current, recomputing those not computed within detect.EscalationRecompute.
func (e *Evaluator) escalationLimits(ctx context.Context, now, hour time.Time, current map[hourlyKey]uint64, issues map[issueKey]issueRef) (map[limitKey]float64, error) {
	ids := make([]uuid.UUID, 0, len(issues))
	for _, i := range issues {
		ids = append(ids, i.id)
	}
	limits := map[limitKey]float64{}
	if len(ids) == 0 {
		return limits, nil
	}
	rows, err := e.pool.Query(ctx, `
SELECT issue_id, environment, hourly_limit, computed_at FROM issue_escalation_limits WHERE issue_id = ANY($1)`, ids)
	if err != nil {
		return nil, fmt.Errorf("alerts: list escalation limits: %w", err)
	}
	fresh := map[limitKey]bool{}
	for rows.Next() {
		var (
			k      limitKey
			limit  float64
			stored time.Time
		)
		if err := rows.Scan(&k.issue, &k.env, &limit, &stored); err != nil {
			rows.Close()
			return nil, fmt.Errorf("alerts: scan escalation limit: %w", err)
		}
		limits[k] = limit
		fresh[k] = now.Sub(stored) < detect.EscalationRecompute
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: list escalation limits: %w", err)
	}

	stale := map[hourlyKey]issueRef{}
	var fingerprints []string
	for k := range current {
		issue, ok := issues[k.issueKey]
		if ok && !fresh[limitKey{issue.id, k.env}] {
			stale[k] = issue
			fingerprints = append(fingerprints, k.fingerprint)
		}
	}
	if len(stale) == 0 {
		return limits, nil
	}

	from := hour.Add(-detect.EscalationHistoryHours * time.Hour)
	history, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, fingerprint_version, fingerprint, bucket, sum(occurrences)
FROM api_errors_1h
WHERE source IN ('exception', 'response') AND bucket >= ? AND bucket < ? AND fingerprint IN ?
GROUP BY project_id, app_id, environment, fingerprint_version, fingerprint, bucket`, from, hour, fingerprints)
	if err != nil {
		return nil, fmt.Errorf("alerts: escalation history query: %w", err)
	}
	hourly := map[hourlyKey][]uint64{}
	for k := range stale {
		hourly[k] = make([]uint64, detect.EscalationHistoryHours)
	}
	for history.Next() {
		var (
			k      hourlyKey
			bucket time.Time
			n      uint64
		)
		if err := history.Scan(&k.project, &k.app, &k.env, &k.version, &k.fingerprint, &bucket, &n); err != nil {
			_ = history.Close()
			return nil, fmt.Errorf("alerts: scan escalation history: %w", err)
		}
		if h, ok := hourly[k]; ok {
			h[int(bucket.UTC().Sub(from)/time.Hour)] += n
		}
	}
	_ = history.Close()
	if err := history.Err(); err != nil {
		return nil, fmt.Errorf("alerts: read escalation history: %w", err)
	}
	for k, issue := range stale {
		limit, _ := detect.EscalationLimit(hourly[k], issue.firstSeen, now)
		if _, err := e.pool.Exec(ctx, `
INSERT INTO issue_escalation_limits (issue_id, environment, hourly_limit, computed_at) VALUES ($1, $2, $3, $4)
ON CONFLICT (issue_id, environment) DO UPDATE SET hourly_limit = EXCLUDED.hourly_limit, computed_at = EXCLUDED.computed_at`,
			issue.id, k.env, limit, now); err != nil {
			return nil, fmt.Errorf("alerts: store escalation limit: %w", err)
		}
		limits[limitKey{issue.id, k.env}] = limit
	}
	return limits, nil
}
