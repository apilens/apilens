package issues

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/features/perfissues"
)

// detectorLabels name the performance detectors in an Issue's title.
var detectorLabels = map[string]string{
	perfissues.DetectorNPlusOne:     "N+1 query",
	perfissues.DetectorSlowQuery:    "Slow query",
	perfissues.DetectorRepeatedHTTP: "Repeated outbound call",
}

// DetectorLabel is the name of a performance detector as a person reads it.
func DetectorLabel(detector string) string {
	if l, ok := detectorLabels[detector]; ok {
		return l
	}
	return "Performance issue"
}

// oldestPerformance returns the earlier of oldest and the minute the
// project's first performance finding was detected in; oldest when it has
// none. A zero oldest means no error rollup yet.
func (u *Upkeep) oldestPerformance(ctx context.Context, project uuid.UUID, oldest time.Time) (time.Time, error) {
	var n uint64
	var first time.Time
	if err := u.ch.QueryRow(ctx, `SELECT count(), toStartOfMinute(min(detected_at)) FROM api_perf_issue_events WHERE project_id = ?`, project).Scan(&n, &first); err != nil {
		return oldest, fmt.Errorf("oldest performance finding: %w", err)
	}
	if n == 0 {
		return oldest, nil
	}
	if oldest.IsZero() || oldest.Unix() <= 0 || first.Before(oldest) {
		return first.UTC(), nil
	}
	return oldest, nil
}

// performanceGroups reads the performance findings detected in [from, upTo),
// grouped like the error rollups: per app, environment and Fingerprint. First
// and last seen are the times of the offender spans.
func (u *Upkeep) performanceGroups(ctx context.Context, project uuid.UUID, from, upTo time.Time) ([]group, error) {
	rows, err := u.ch.Query(ctx, `
		SELECT app_id, environment, fingerprint, fingerprint_version, count(), min(timestamp), max(timestamp)
		FROM api_perf_issue_events
		WHERE project_id = ? AND detected_at >= fromUnixTimestamp64Milli(?, 'UTC') AND detected_at < fromUnixTimestamp64Milli(?, 'UTC')
		GROUP BY app_id, environment, fingerprint, fingerprint_version
		ORDER BY app_id, environment, fingerprint`, project, from.UnixMilli(), upTo.UnixMilli())
	if err != nil {
		return nil, fmt.Errorf("read performance findings: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []group
	for rows.Next() {
		g := group{source: SourcePerformance}
		if err := rows.Scan(&g.app, &g.environment, &g.fingerprint, &g.version, &g.occurrences, &g.firstSeen, &g.lastSeen); err != nil {
			return nil, fmt.Errorf("read performance findings: %w", err)
		}
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read performance findings: %w", err)
	}
	return out, nil
}

// performanceIssueFor creates the Issue of a performance group from its
// latest finding: titled by the detector and the statement or URL shape, with
// the endpoint as the culprit.
func (u *Upkeep) performanceIssueFor(ctx context.Context, tx pgx.Tx, project uuid.UUID, g group) (uuid.UUID, error) {
	var detector, subject, method, path string
	if err := u.ch.QueryRow(ctx, `
		SELECT detector, subject, root_method, root_path FROM api_perf_issue_events
		WHERE project_id = ? AND fingerprint = ? AND fingerprint_version = ? AND app_id = ?
		ORDER BY timestamp DESC LIMIT 1`, project, g.fingerprint, g.version, g.app).Scan(&detector, &subject, &method, &path); err != nil {
		return uuid.Nil, fmt.Errorf("sample performance finding: %w", err)
	}
	culprit := method + " " + path
	if method == "" && path == "" {
		culprit = ""
	}
	var id uuid.UUID
	err := tx.QueryRow(ctx, `
		INSERT INTO issues (project_id, app_id, fingerprint, fingerprint_version, source, detector, title, culprit, first_seen, last_seen)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (project_id, app_id, fingerprint_version, fingerprint) DO UPDATE SET updated_at = now()
		RETURNING id`,
		project, g.app, g.fingerprint, int16(g.version), SourcePerformance, detector, performanceTitle(detector, subject), culprit,
		g.firstSeen.UTC(), g.lastSeen.UTC()).Scan(&id)
	return id, err
}

// performanceTitle is "<detector label>: <statement or URL shape>", capped.
func performanceTitle(detector, subject string) string {
	line := DetectorLabel(detector)
	if subject != "" {
		line += ": " + subject
	}
	if r := []rune(line); len(r) > maxTitleChars {
		line = string(r[:maxTitleChars])
	}
	return line
}
