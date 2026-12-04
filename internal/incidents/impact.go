package incidents

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
)

// Impact is who and what an Incident hurt (ADR 0014). It is computed from the
// raw request rows bounded to the Incident's window and scope, because the
// rollups carry no Consumer columns.

// RuleCriteria is what one of an Incident's alert rules measures.
type RuleCriteria struct {
	Metric    string
	Threshold float64
}

// Failure says which responses hurt a Consumer: a status code in
// [StatusFrom, StatusTo] (StatusTo 0 is no upper bound, StatusFrom 0 no
// status test), or a response slower than SlowerThanMs (0 is no latency test).
type Failure struct {
	StatusFrom, StatusTo uint16
	SlowerThanMs         float64
}

var latencyMetrics = map[string]bool{"p50": true, "p75": true, "p95": true}

// FailureOf derives what a failed or degraded response is from the rules of
// an Incident's Alerts. A latency rule makes a response slower than its
// threshold degraded; the error rules choose the status codes; any other
// rule, or none, counts every 4xx and 5xx.
func FailureOf(rules []RuleCriteria) Failure {
	var f Failure
	statusRule := false
	for _, r := range rules {
		if latencyMetrics[r.Metric] {
			if f.SlowerThanMs == 0 || r.Threshold < f.SlowerThanMs {
				f.SlowerThanMs = r.Threshold
			}
			continue
		}
		from, to := uint16(400), uint16(0)
		switch {
		case strings.HasPrefix(r.Metric, "server_error"):
			from = 500
		case strings.HasPrefix(r.Metric, "client_error"):
			to = 499
		}
		if !statusRule {
			f.StatusFrom, f.StatusTo, statusRule = from, to, true
			continue
		}
		f.StatusFrom = min(f.StatusFrom, from)
		if f.StatusTo != 0 && (to == 0 || to > f.StatusTo) {
			f.StatusTo = to
		}
	}
	if !statusRule && f.SlowerThanMs == 0 {
		f.StatusFrom = 400
	}
	return f
}

// condition is the SQL test of a failed or degraded request row. The values
// are numbers, so formatting them in is safe.
func (f Failure) condition() string {
	var parts []string
	if f.StatusFrom > 0 {
		c := fmt.Sprintf("status_code >= %d", f.StatusFrom)
		if f.StatusTo > 0 {
			c += fmt.Sprintf(" AND status_code <= %d", f.StatusTo)
		}
		parts = append(parts, "("+c+")")
	}
	if f.SlowerThanMs > 0 {
		parts = append(parts, fmt.Sprintf("response_time_ms > %s", fmt.Sprint(f.SlowerThanMs)))
	}
	if len(parts) == 0 {
		return "0"
	}
	return strings.Join(parts, " OR ")
}

// Scope bounds an Impact: the Incident's project, environment, apps and
// window, and what counts as a failure.
type Scope struct {
	ProjectID   uuid.UUID
	Environment string
	AppIDs      []uuid.UUID
	From, To    time.Time
	Failure     Failure
}

// AffectedConsumer is an identified Consumer that received at least one
// failed or degraded response.
type AffectedConsumer struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Group    string    `json:"group"`
	Requests int64     `json:"requests"`
	Failures int64     `json:"failures"`
	FirstAt  time.Time `json:"first_at"`
	LastAt   time.Time `json:"last_at"`
}

// AnonymousTraffic is the one bucket of requests that carry no Consumer.
type AnonymousTraffic struct {
	Requests int64 `json:"requests"`
	Failures int64 `json:"failures"`
	// Share is the fraction, 0 to 1, of all failures that were anonymous.
	Share float64 `json:"share"`
}

// AffectedEndpoint is an endpoint that failed at least once.
type AffectedEndpoint struct {
	Method       string  `json:"method"`
	Path         string  `json:"path"`
	Requests     int64   `json:"requests"`
	Failures     int64   `json:"failures"`
	FailingShare float64 `json:"failing_share"`
	P95Ms        float64 `json:"p95_ms"`
}

// Impact is the full Impact of an Incident.
type Impact struct {
	Consumers []AffectedConsumer `json:"consumers"`
	Anonymous AnonymousTraffic   `json:"anonymous"`
	Endpoints []AffectedEndpoint `json:"endpoints"`
	// PeakFailingShare is the highest fraction, 0 to 1, of a minute's
	// requests that failed.
	PeakFailingShare float64 `json:"peak_failing_share"`
}

// ImpactSummary is what an Incident caches of its Impact.
type ImpactSummary struct {
	AffectedConsumers int
	AnonymousShare    float64
	EndpointCount     int
	PeakFailingShare  float64
}

// Summary reduces the Impact to what is cached on the Incident.
func (i Impact) Summary() ImpactSummary {
	return ImpactSummary{
		AffectedConsumers: len(i.Consumers), AnonymousShare: i.Anonymous.Share,
		EndpointCount: len(i.Endpoints), PeakFailingShare: i.PeakFailingShare,
	}
}

// Line is the one line a notification shows, for example
// "38 consumers · 4 endpoints · 41% failing".
func (s ImpactSummary) Line() string {
	pct := math.Round(s.PeakFailingShare * 100)
	failing := fmt.Sprintf("%.0f%%", pct)
	if pct < 1 && s.PeakFailingShare > 0 {
		failing = "<1%"
	}
	return fmt.Sprintf("%s · %s · %s failing", plural(s.AffectedConsumers, "consumer"), plural(s.EndpointCount, "endpoint"), failing)
}

func plural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

// Reader computes Impact from the raw requests in ClickHouse.
type Reader struct{ conn driver.Conn }

// NewReader returns a Reader over the ClickHouse connection.
func NewReader(conn driver.Conn) *Reader { return &Reader{conn: conn} }

// FingerprintBreakdown is the share of the scope's failures each Fingerprint
// is behind, largest first. A failure with no Fingerprint (a slow response, or
// one the ingest could not fingerprint) counts in the total but is not listed.
func (r *Reader) FingerprintBreakdown(ctx context.Context, s Scope) ([]FingerprintShare, error) {
	failed := s.Failure.condition()
	rows, err := r.conn.Query(ctx, `
		SELECT fingerprint, countIf(`+failed+`) AS failures, uniqExactIf((method, path), `+failed+`) AS endpoints,
		       sum(countIf(`+failed+`)) OVER () AS total
		FROM api_requests
		WHERE project_id = ? AND environment = ? AND app_id IN ? AND timestamp >= ? AND timestamp <= ?
		GROUP BY fingerprint HAVING failures > 0
		ORDER BY failures DESC, fingerprint`, s.ProjectID, s.Environment, s.AppIDs, s.From.UTC(), s.To.UTC())
	if err != nil {
		return nil, fmt.Errorf("incidents: fingerprint breakdown: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []FingerprintShare{}
	for rows.Next() {
		var fp string
		var failures, endpoints, total uint64
		if err := rows.Scan(&fp, &failures, &endpoints, &total); err != nil {
			return nil, fmt.Errorf("incidents: scan fingerprint breakdown: %w", err)
		}
		if fp == "" {
			continue
		}
		out = append(out, FingerprintShare{Fingerprint: fp, Failures: int64(failures), Share: float64(failures) / float64(total), Endpoints: int(endpoints)})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("incidents: fingerprint breakdown: %w", err)
	}
	return out, nil
}

// Compute reads the Impact of the scope.
func (r *Reader) Compute(ctx context.Context, s Scope) (Impact, error) {
	where := `project_id = ? AND environment = ? AND app_id IN ? AND timestamp >= ? AND timestamp <= ?`
	args := []any{s.ProjectID, s.Environment, s.AppIDs, s.From.UTC(), s.To.UTC()}
	failed := s.Failure.condition()
	out := Impact{Consumers: []AffectedConsumer{}, Endpoints: []AffectedEndpoint{}}

	rows, err := r.conn.Query(ctx, `
		SELECT consumer_id, argMax(consumer_name, timestamp), argMax(consumer_group, timestamp),
		       count(), countIf(`+failed+`), minIf(timestamp, `+failed+`), maxIf(timestamp, `+failed+`)
		FROM api_requests WHERE `+where+`
		GROUP BY consumer_id HAVING countIf(`+failed+`) > 0
		ORDER BY countIf(`+failed+`) DESC, consumer_id`, args...)
	if err != nil {
		return Impact{}, fmt.Errorf("incidents: consumer impact: %w", err)
	}
	var totalFailures int64
	for rows.Next() {
		var c AffectedConsumer
		var requests, failures uint64
		if err := rows.Scan(&c.ID, &c.Name, &c.Group, &requests, &failures, &c.FirstAt, &c.LastAt); err != nil {
			_ = rows.Close()
			return Impact{}, fmt.Errorf("incidents: scan consumer impact: %w", err)
		}
		c.Requests, c.Failures = int64(requests), int64(failures)
		c.FirstAt, c.LastAt = c.FirstAt.UTC(), c.LastAt.UTC()
		totalFailures += c.Failures
		if c.ID == "" {
			out.Anonymous = AnonymousTraffic{Requests: c.Requests, Failures: c.Failures}
			continue
		}
		out.Consumers = append(out.Consumers, c)
	}
	if err := rows.Err(); err != nil {
		return Impact{}, fmt.Errorf("incidents: consumer impact: %w", err)
	}
	if totalFailures > 0 {
		out.Anonymous.Share = float64(out.Anonymous.Failures) / float64(totalFailures)
	}

	rows, err = r.conn.Query(ctx, `
		SELECT method, path, count(), countIf(`+failed+`), quantile(0.95)(response_time_ms)
		FROM api_requests WHERE `+where+`
		GROUP BY method, path HAVING countIf(`+failed+`) > 0
		ORDER BY countIf(`+failed+`) DESC, path, method`, args...)
	if err != nil {
		return Impact{}, fmt.Errorf("incidents: endpoint impact: %w", err)
	}
	for rows.Next() {
		var e AffectedEndpoint
		var requests, failures uint64
		if err := rows.Scan(&e.Method, &e.Path, &requests, &failures, &e.P95Ms); err != nil {
			_ = rows.Close()
			return Impact{}, fmt.Errorf("incidents: scan endpoint impact: %w", err)
		}
		e.Requests, e.Failures = int64(requests), int64(failures)
		e.FailingShare = float64(failures) / float64(requests)
		out.Endpoints = append(out.Endpoints, e)
	}
	if err := rows.Err(); err != nil {
		return Impact{}, fmt.Errorf("incidents: endpoint impact: %w", err)
	}

	if err := r.conn.QueryRow(ctx, `
		SELECT coalesce(max(share), 0) FROM (
			SELECT countIf(`+failed+`) / count() AS share FROM api_requests WHERE `+where+`
			GROUP BY toStartOfMinute(timestamp))`, args...).Scan(&out.PeakFailingShare); err != nil {
		return Impact{}, fmt.Errorf("incidents: peak failing share: %w", err)
	}
	return out, nil
}
