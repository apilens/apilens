package alerts

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// WithIngestHealth makes Traffic drop and uptime hold back for projects
// whose ingest is in trouble. Without it nothing is held back.
func (e *Evaluator) WithIngestHealth(h IngestHealth) *Evaluator {
	e.ingest = h
	return e
}

// trafficDropFindings judges the requests of every endpoint and every app
// environment over the 5 minutes before now against what its Baseline
// expected. Every scope with a Baseline gets a finding, quiet or not: silence
// is the signal, so a scope without requests is not "no data". An app
// environment in its Learning period is not judged. Like the other
// Detectors, the window ends at the start of the minute of now.
func (e *Evaluator) trafficDropFindings(ctx context.Context, now time.Time, apps map[uuid.UUID]db.ListDetectorAppsRow) (map[detectorScope]burnFinding, error) {
	end := now.UTC().Truncate(time.Minute)
	windowStart := end.Add(-detect.TrafficWindow)
	projectSet := map[uuid.UUID]bool{}
	for _, a := range apps {
		projectSet[a.ProjectID] = true
	}
	projects := make([]uuid.UUID, 0, len(projectSet))
	for p := range projectSet {
		projects = append(projects, p)
	}
	if len(projects) == 0 {
		return nil, nil
	}

	seen, err := e.requestsBetween(ctx, projects, windowStart, end)
	if err != nil {
		return nil, err
	}
	trailing, err := e.requestsBetween(ctx, projects, windowStart.Add(-detect.LearningPeriod), windowStart)
	if err != nil {
		return nil, err
	}
	yesterday, err := e.requestsBetween(ctx, projects, windowStart.Add(-24*time.Hour-detect.TrafficYesterdayMargin), end.Add(-24*time.Hour+detect.TrafficYesterdayMargin))
	if err != nil {
		return nil, err
	}
	firstSeen, err := e.firstSeen(ctx, projects)
	if err != nil {
		return nil, err
	}
	var weekly map[detectorScope][]float64
	for _, first := range firstSeen {
		if detect.ModeFor(end.Sub(first)) == detect.SameHourOfWeek {
			if weekly, err = e.sameHourOfWeekRequests(ctx, projects, end.Add(-time.Minute)); err != nil {
				return nil, err
			}
			break
		}
	}

	yesterdayWindows := float64((detect.TrafficWindow + 2*detect.TrafficYesterdayMargin) / detect.TrafficWindow)
	out := map[detectorScope]burnFinding{}
	for s := range trailing {
		env := detectorScope{project: s.project, app: s.app, env: s.env}
		first, ok := firstSeen[env]
		if !ok {
			continue
		}
		var expected float64
		discount := 1.0
		switch detect.ModeFor(end.Sub(first)) {
		case detect.Learning:
			continue
		case detect.SameHourOfWeek:
			if samples := weekly[s]; len(samples) >= detect.MinSeasonalSamples {
				expected = detect.Median(samples) / (float64(time.Hour) / float64(detect.TrafficWindow))
				break
			}
			fallthrough
		default:
			// Traffic follows the day, so the last 24 hours' mean would call
			// every night a drop: use the same time yesterday instead.
			expected, discount = float64(yesterday[s])/yesterdayWindows, detect.TrafficYesterdayDiscount
		}
		observed := seen[s]
		sensitivity, _ := detect.ParseSensitivity(apps[s.app].Sensitivity)
		out[s] = burnFinding{
			breached: detect.JudgeTrafficDrop(discount*expected, observed, sensitivity),
			observed: float64(observed) / detect.TrafficWindow.Minutes(),
			baseline: expected / detect.TrafficWindow.Minutes(),
			hasData:  true,
		}
	}
	return out, nil
}

// requestsBetween is each endpoint's request count in [from, to), and the
// total of each app environment under the endpoint "".
func (e *Evaluator) requestsBetween(ctx context.Context, projects []uuid.UUID, from, to time.Time) (map[detectorScope]uint64, error) {
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, sum(requests)
FROM api_requests_1m
WHERE project_id IN ? AND bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path`, projects, from, to)
	if err != nil {
		return nil, fmt.Errorf("alerts: traffic drop query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[detectorScope]uint64{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			n            uint64
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &n); err != nil {
			return nil, fmt.Errorf("alerts: scan traffic drop: %w", err)
		}
		s.endpoint = method + " " + path
		out[s] += n
		s.endpoint = ""
		out[s] += n
	}
	return out, rows.Err()
}

// sameHourOfWeekRequests is, for each endpoint and each app environment, the
// requests in the hour containing at, for each of the previous
// detect.SeasonalWeeks weeks that had requests in it.
func (e *Evaluator) sameHourOfWeekRequests(ctx context.Context, projects []uuid.UUID, at time.Time) (map[detectorScope][]float64, error) {
	hour := at.UTC().Truncate(time.Hour)
	hours := make([]time.Time, 0, detect.SeasonalWeeks)
	for w := 1; w <= detect.SeasonalWeeks; w++ {
		hours = append(hours, hour.Add(-time.Duration(w)*7*24*time.Hour))
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, bucket, sum(requests)
FROM api_requests_1h
WHERE project_id IN ? AND bucket IN ?
GROUP BY project_id, app_id, environment, method, path, bucket`, projects, hours)
	if err != nil {
		return nil, fmt.Errorf("alerts: seasonal traffic query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	type weekScope struct {
		scope  detectorScope
		bucket time.Time
	}
	perWeek := map[weekScope]uint64{}
	for rows.Next() {
		var (
			s            detectorScope
			method, path string
			bucket       time.Time
			n            uint64
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &method, &path, &bucket, &n); err != nil {
			return nil, fmt.Errorf("alerts: scan seasonal traffic: %w", err)
		}
		s.endpoint = method + " " + path
		perWeek[weekScope{s, bucket.UTC()}] += n
		s.endpoint = ""
		perWeek[weekScope{s, bucket.UTC()}] += n
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("alerts: read seasonal traffic: %w", err)
	}
	out := map[detectorScope][]float64{}
	for ws, n := range perWeek {
		out[ws.scope] = append(out[ws.scope], float64(n))
	}
	for _, v := range out {
		slices.Sort(v)
	}
	return out, nil
}
