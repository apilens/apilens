package alerts

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// p95 is the 95th percentile of the t-digest the rollups store (the fourth of
// the stored levels).
const p95 = "toFloat64(quantilesTDigestMerge(0.5, 0.75, 0.9, 0.95, 0.99)(latency)[4])"

type latencyWindow struct {
	requests uint64
	p95      float64
}

// latencyRegressionFindings judges the p95 of every endpoint over the minute
// before now against its Baseline (detect.JudgeLatencyRegression). The
// Alert needs detect.LatencyEvaluations breaching evaluations in a row,
// which the detector state counts (detect.LatencyNotifyAfter). An app
// environment in its Learning period is not judged.
func (e *Evaluator) latencyRegressionFindings(ctx context.Context, now time.Time, apps map[uuid.UUID]db.ListDetectorAppsRow) (map[detectorScope]burnFinding, error) {
	end := now.UTC().Truncate(time.Minute)
	windowStart := end.Add(-detect.LatencyWindow)

	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, sum(requests), `+p95+`
FROM api_requests_1m
WHERE bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path`, windowStart, end)
	if err != nil {
		return nil, fmt.Errorf("alerts: latency regression query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	window := map[detectorScope]latencyWindow{}
	out := map[detectorScope]burnFinding{}
	candidates := map[detectorScope]bool{}
	projects := map[uuid.UUID]bool{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			w            latencyWindow
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &w.requests, &w.p95); err != nil {
			return nil, fmt.Errorf("alerts: scan latency regression: %w", err)
		}
		s.endpoint = method + " " + path
		window[s] = w
		out[s] = burnFinding{hasData: w.requests > 0}
		if w.requests >= detect.EndpointMinRequests {
			candidates[s] = true
			projects[s.project] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: read latency regression: %w", err)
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
	trailing, err := e.trailingP95(ctx, projectIDs, windowStart.Add(-detect.LearningPeriod), windowStart)
	if err != nil {
		return nil, err
	}
	weekly, err := e.sameHourOfWeekP95(ctx, projectIDs, windowStart)
	if err != nil {
		return nil, err
	}

	for s := range candidates {
		w := window[s]
		sensitivity, _ := detect.ParseSensitivity(apps[s.app].Sensitivity)
		env := detectorScope{project: s.project, app: s.app, env: s.env}
		var baseline float64
		switch detect.ModeFor(end.Sub(firstSeen[env])) {
		case detect.Learning:
			continue
		case detect.SameHourOfWeek:
			if p, ok := detect.SeasonalMedian(weekly[s]); ok {
				baseline = p
				break
			}
			fallthrough
		default:
			t, ok := trailing[s]
			if !ok || t.requests == 0 {
				continue
			}
			baseline = t.p95
		}
		out[s] = burnFinding{
			breached: detect.JudgeLatencyRegression(w.requests, w.p95, baseline, sensitivity),
			observed: w.p95,
			baseline: baseline,
			hasData:  true,
		}
	}
	return out, nil
}

// trailingP95 is each endpoint's request count and p95 in [from, to).
func (e *Evaluator) trailingP95(ctx context.Context, projects []uuid.UUID, from, to time.Time) (map[detectorScope]latencyWindow, error) {
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, sum(requests), `+p95+`
FROM api_requests_1m
WHERE project_id IN ? AND bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path`, projects, from, to)
	if err != nil {
		return nil, fmt.Errorf("alerts: trailing latency query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope]latencyWindow{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			w            latencyWindow
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &w.requests, &w.p95); err != nil {
			return nil, fmt.Errorf("alerts: scan trailing latency: %w", err)
		}
		s.endpoint = method + " " + path
		out[s] = w
	}
	return out, rows.Err()
}

// sameHourOfWeekP95 is each endpoint's p95 in the hour containing at, for
// each of the previous detect.SeasonalWeeks weeks that had requests in it.
func (e *Evaluator) sameHourOfWeekP95(ctx context.Context, projects []uuid.UUID, at time.Time) (map[detectorScope][]float64, error) {
	hour := at.UTC().Truncate(time.Hour)
	hours := make([]time.Time, 0, detect.SeasonalWeeks)
	for w := 1; w <= detect.SeasonalWeeks; w++ {
		hours = append(hours, hour.Add(-time.Duration(w)*7*24*time.Hour))
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, sum(requests), `+p95+`
FROM api_requests_1h
WHERE project_id IN ? AND bucket IN ?
GROUP BY project_id, app_id, environment, method, path, bucket`, projects, hours)
	if err != nil {
		return nil, fmt.Errorf("alerts: seasonal latency query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope][]float64{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			w            latencyWindow
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &w.requests, &w.p95); err != nil {
			return nil, fmt.Errorf("alerts: scan seasonal latency: %w", err)
		}
		if w.requests == 0 {
			continue
		}
		s.endpoint = method + " " + path
		out[s] = append(out[s], w.p95)
	}
	return out, rows.Err()
}
