package alerts

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// clientErrorBurstFindings judges the 4xx responses of every endpoint over
// the 5 minutes before now against its Baseline (detect.ClientErrorBurst).
// An app environment in its Learning period is not judged. Like Error burn,
// the windows end at the start of the minute of now.
func (e *Evaluator) clientErrorBurstFindings(ctx context.Context, now time.Time, appNames map[uuid.UUID]db.ListDetectorAppsRow, x exclusions) (map[detectorScope]burnFinding, error) {
	end := now.UTC().Truncate(time.Minute)
	windowStart := end.Add(-detect.ClientBurstWindow)

	serverCaused, err := e.serverCausedClientErrors(ctx, windowStart, end, x)
	if err != nil {
		return nil, err
	}
	gone, err := e.excludedResponses(ctx, x, "api_errors_1m", windowStart, end)
	if err != nil {
		return nil, err
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, sum(requests), sum(client_errors)
FROM api_requests_1m
WHERE bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path`, windowStart, end)
	if err != nil {
		return nil, fmt.Errorf("alerts: client error burst query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	window := map[detectorScope]rateCounts{}
	candidates := map[detectorScope]bool{}
	projects := map[uuid.UUID]bool{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			c            rateCounts
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &c.requests, &c.clientErrors); err != nil {
			return nil, fmt.Errorf("alerts: scan client error burst: %w", err)
		}
		s.endpoint = method + " " + path
		if x.skips(s.project, s.app, s.endpoint) {
			continue
		}
		g := gone[burnScope{s.project, s.app, s.env, method, path}]
		c.requests, c.clientErrors = subtract(c.requests, g.requests), subtract(c.clientErrors, g.client)
		c.clientErrors = subtract(c.clientErrors, serverCaused[s])
		window[s] = c
		if c.clientErrors >= detect.BurstMinResponses {
			candidates[s] = true
			projects[s.project] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: read client error burst: %w", err)
	}

	out := make(map[detectorScope]burnFinding, len(window))
	for s, c := range window {
		out[s] = burnFinding{hasData: c.requests > 0}
	}
	if len(candidates) == 0 {
		return out, nil
	}
	projectIDs := make([]uuid.UUID, 0, len(projects))
	for p := range projects {
		projectIDs = append(projectIDs, p)
	}

	firstSeen, err := e.firstSeen(ctx, projectIDs)
	if err != nil {
		return nil, err
	}
	trailing, err := e.rateBetween(ctx, projectIDs, windowStart.Add(-detect.LearningPeriod), windowStart, x)
	if err != nil {
		return nil, err
	}
	weekly, err := e.sameHourOfWeekRates(ctx, projectIDs, end.Add(-time.Minute), x)
	if err != nil {
		return nil, err
	}

	for s := range candidates {
		c := window[s]
		sensitivity, _ := detect.ParseSensitivity(appNames[s.app].Sensitivity)
		env := detectorScope{project: s.project, app: s.app, env: s.env}
		var baseline float64
		switch detect.ModeFor(end.Sub(firstSeen[env])) {
		case detect.Learning:
			continue
		case detect.SameHourOfWeek:
			if rate, ok := detect.SeasonalRate(weekly[s], sensitivity); ok {
				baseline = min(rate, 1)
				break
			}
			fallthrough
		default:
			t, ok := trailing[s]
			if !ok || t.requests == 0 {
				continue
			}
			baseline = float64(t.clientErrors) / float64(t.requests)
		}
		out[s] = burnFinding{
			breached: detect.JudgeClientErrorBurst(c.requests, c.clientErrors, baseline, sensitivity),
			observed: float64(c.clientErrors) / float64(c.requests),
			baseline: baseline,
			hasData:  true,
		}
	}
	return out, nil
}

type rateCounts struct{ requests, clientErrors uint64 }

// subtract is a - b, never below zero.
func subtract(a, b uint64) uint64 {
	if b > a {
		return 0
	}
	return a - b
}

// firstSeen is when each app environment of the projects first had traffic,
// to the hour (the hourly rollup keeps it for a year).
func (e *Evaluator) firstSeen(ctx context.Context, projects []uuid.UUID) (map[detectorScope]time.Time, error) {
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, min(bucket)
FROM api_requests_1h
WHERE project_id IN ?
GROUP BY project_id, app_id, environment`, projects)
	if err != nil {
		return nil, fmt.Errorf("alerts: first seen query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope]time.Time{}
	for rows.Next() {
		var (
			s detectorScope
			t time.Time
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &t); err != nil {
			return nil, fmt.Errorf("alerts: scan first seen: %w", err)
		}
		out[s] = t
	}
	return out, rows.Err()
}

// rateBetween is each endpoint's request and 4xx counts in [from, to).
func (e *Evaluator) rateBetween(ctx context.Context, projects []uuid.UUID, from, to time.Time, x exclusions) (map[detectorScope]rateCounts, error) {
	serverCaused, err := e.serverCausedClientErrors(ctx, from, to, x)
	if err != nil {
		return nil, err
	}
	gone, err := e.excludedResponses(ctx, x, "api_errors_1m", from, to)
	if err != nil {
		return nil, err
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, sum(requests), sum(client_errors)
FROM api_requests_1m
WHERE project_id IN ? AND bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path`, projects, from, to)
	if err != nil {
		return nil, fmt.Errorf("alerts: trailing baseline query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope]rateCounts{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			c            rateCounts
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &c.requests, &c.clientErrors); err != nil {
			return nil, fmt.Errorf("alerts: scan trailing baseline: %w", err)
		}
		s.endpoint = method + " " + path
		g := gone[burnScope{s.project, s.app, s.env, method, path}]
		c.requests, c.clientErrors = subtract(c.requests, g.requests), subtract(c.clientErrors, g.client)
		c.clientErrors = subtract(c.clientErrors, serverCaused[s])
		out[s] = c
	}
	return out, rows.Err()
}

// sameHourOfWeekRates is each endpoint's 4xx rate in the hour containing at,
// for each of the previous detect.SeasonalWeeks weeks that had requests in it.
func (e *Evaluator) sameHourOfWeekRates(ctx context.Context, projects []uuid.UUID, at time.Time, x exclusions) (map[detectorScope][]float64, error) {
	hour := at.UTC().Truncate(time.Hour)
	hours := make([]time.Time, 0, detect.SeasonalWeeks)
	serverCaused := map[time.Time]map[detectorScope]uint64{}
	gone := map[time.Time]map[burnScope]excludedResponses{}
	for w := 1; w <= detect.SeasonalWeeks; w++ {
		h := hour.Add(-time.Duration(w) * 7 * 24 * time.Hour)
		hours = append(hours, h)
		counts, err := e.serverCausedClientErrors(ctx, h, h.Add(time.Hour), x)
		if err != nil {
			return nil, err
		}
		serverCaused[h] = counts
		if gone[h], err = e.excludedResponses(ctx, x, "api_errors_1h", h, h.Add(time.Hour)); err != nil {
			return nil, err
		}
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, bucket, sum(requests), sum(client_errors)
FROM api_requests_1h
WHERE project_id IN ? AND bucket IN ?
GROUP BY project_id, app_id, environment, method, path, bucket`, projects, hours)
	if err != nil {
		return nil, fmt.Errorf("alerts: seasonal baseline query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope][]float64{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			bucket       time.Time
			c            rateCounts
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &bucket, &c.requests, &c.clientErrors); err != nil {
			return nil, fmt.Errorf("alerts: scan seasonal baseline: %w", err)
		}
		if c.requests == 0 {
			continue
		}
		s.endpoint = method + " " + path
		g := gone[bucket.UTC()][burnScope{s.project, s.app, s.env, method, path}]
		c.requests, c.clientErrors = subtract(c.requests, g.requests), subtract(c.clientErrors, g.client)
		c.clientErrors = subtract(c.clientErrors, serverCaused[bucket.UTC()][s])
		out[s] = append(out[s], float64(c.clientErrors)/float64(c.requests))
	}
	return out, rows.Err()
}
