package alerts

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts/detect"
)

// exclusions are the Exclusions of one Detector across projects: apps,
// endpoints and status codes it never counts.
type exclusions []db.DetectorExclusion

func (e *Evaluator) loadExclusions(ctx context.Context, key detect.Key) (exclusions, error) {
	rows, err := db.New(e.pool).ListDetectorExclusionsOf(ctx, string(key))
	if err != nil {
		return nil, fmt.Errorf("alerts: list detector exclusions: %w", err)
	}
	return rows, nil
}

func (x exclusions) covers(row db.DetectorExclusion, project, app uuid.UUID) bool {
	return row.ProjectID == project && (row.AppID == nil || *row.AppID == app)
}

// skips reports whether the app, or the endpoint ("METHOD /route", "" for
// the app-level view) of the app, is excluded.
func (x exclusions) skips(project, app uuid.UUID, endpoint string) bool {
	for _, r := range x {
		switch {
		case r.Kind == "app" && x.covers(r, project, app):
			return true
		case r.Kind == "endpoint" && endpoint != "" && r.Value == endpoint && x.covers(r, project, app):
			return true
		}
	}
	return false
}

// status reports whether responses with the status code are excluded for
// the app.
func (x exclusions) status(project, app uuid.UUID, code uint16) bool {
	for _, r := range x {
		if r.Kind == "status_code" && r.Value == fmt.Sprint(code) && x.covers(r, project, app) {
			return true
		}
	}
	return false
}

// statusCodes are the excluded status codes of any project, to narrow a
// query before status is asked per app.
func (x exclusions) statusCodes() []uint16 {
	var out []uint16
	for _, r := range x {
		var code uint16
		if _, err := fmt.Sscan(r.Value, &code); r.Kind == "status_code" && err == nil {
			out = append(out, code)
		}
	}
	return out
}

// excludedResponses counts, per endpoint, the responses with an excluded
// status code in [from, to) of an api_errors rollup (table). Requests counts
// them all, client and server the 4xx and the 5xx among them.
type excludedResponses struct{ requests, client, server uint64 }

func (e *Evaluator) excludedResponses(ctx context.Context, x exclusions, table string, from, to time.Time) (map[burnScope]excludedResponses, error) {
	codes := x.statusCodes()
	if len(codes) == 0 {
		return nil, nil
	}
	rows, err := e.ch.Query(ctx, `
SELECT project_id, app_id, environment, method, path, status_code, sum(occurrences)
FROM `+table+`
WHERE source = 'response' AND status_code IN ? AND bucket >= ? AND bucket < ?
GROUP BY project_id, app_id, environment, method, path, status_code`, codes, from, to)
	if err != nil {
		return nil, fmt.Errorf("alerts: excluded responses query: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[burnScope]excludedResponses{}
	for rows.Next() {
		var (
			s    burnScope
			code uint16
			n    uint64
		)
		if err := rows.Scan(&s.project, &s.app, &s.env, &s.method, &s.path, &code, &n); err != nil {
			return nil, fmt.Errorf("alerts: scan excluded responses: %w", err)
		}
		if !x.status(s.project, s.app, code) {
			continue
		}
		c := out[s]
		c.requests += n
		if code >= 500 {
			c.server += n
		} else {
			c.client += n
		}
		out[s] = c
	}
	return out, rows.Err()
}

// excludedBurnWindows is excludedResponses for Error burn's four windows
// (5 minutes, 30 minutes, 1 hour and 6 hours) ending at end.
func (e *Evaluator) excludedBurnWindows(ctx context.Context, x exclusions, end time.Time) (map[burnScope][4]excludedResponses, error) {
	out := map[burnScope][4]excludedResponses{}
	for i, d := range []time.Duration{5 * time.Minute, 30 * time.Minute, time.Hour, errorBurnLookback} {
		counts, err := e.excludedResponses(ctx, x, "api_errors_1m", end.Add(-d), end)
		if err != nil {
			return nil, err
		}
		for s, c := range counts {
			w := out[s]
			w[i] = c
			out[s] = w
		}
	}
	return out, nil
}
